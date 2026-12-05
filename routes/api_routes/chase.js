/**
 * Bit Chase (original maze-chase game) API, mounted at /api/chase.
 *
 * Rewards are Play Points only (helpers/playPoints.js): the one shared wallet
 * is RunnerProfile.points. Every game credit goes through creditGamePoints
 * (per-user daily budget) and is logged with recordGamePoints as game
 * 'Bit Chase', so it counts for the game streak, the weekly game board and
 * most-played. Never GH/s, BTC, hashpower or balance.
 *
 * The app computes the score; the server only checks that a reported game is
 * plausible for the time the session really ran (helpers/chaseRules.js).
 * Implausible games get 0 points, don't touch bests, unlocks or leaderboards,
 * and the session is flagged.
 */
import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import ChaseProfile from '../../models/ChaseProfile.js';
import ChaseSession from '../../models/ChaseSession.js';
import ChaseScore from '../../models/ChaseScore.js';
import RunnerProfile from '../../models/RunnerProfile.js';
import UserMiningDetail from '../../models/UserMiningDetails.js';
import { cached } from '../../helpers/ttlCache.js';
import { requestDayString } from '../../helpers/clientTime.js';
import { creditGamePoints, ensurePointsProfile, spendPoints } from '../../helpers/playPoints.js';
import { displayName, recordGamePoints } from '../../helpers/gameEngagement.js';
import { utcDay, isoWeek } from '../../helpers/runnerRules.js';
import { buildChaseConfig, getChaseSettings } from '../../helpers/chaseSettings.js';
import {
  CHASE_GAME_NAME, MAZE_IDS, FREE_MAZES, DEFAULT_MAZE, FREE_ITEMS, DEFAULT_EQUIPPED, SESSION_TTL_MS,
  MAX_CONTINUES_PER_SESSION, MAX_BOUGHT_LIVES_PER_SESSION, BASE_LIVES, findChaseItem, nextMaze, checkChaseGame, chasePoints,
  startLivesFor,
} from '../../helpers/chaseRules.js';

const router = express.Router();
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });

/** The acting user's id (appUserAuth has already matched it to the token). */
function userIdFrom(req) {
  const v = req.params.userId ?? req.body?.user_id ?? req.body?.userId ?? req.query?.userId ?? req.query?.user_id;
  return typeof v === 'string' && OBJECT_ID.test(v.trim()) ? v.trim().toLowerCase() : null;
}

function sessionIdFrom(req) {
  const v = req.body?.session_id;
  return typeof v === 'string' && OBJECT_ID.test(v) ? v : null;
}

async function ensureChaseProfile(user) {
  try {
    return await ChaseProfile.findOneAndUpdate(
      { user },
      { $setOnInsert: { owned: [], unlockedMazes: [...FREE_MAZES], equipped: DEFAULT_EQUIPPED } },
      { upsert: true, new: true, lean: true },
    );
  } catch (err) {
    if (err.code === 11000) return ChaseProfile.findOne({ user }).lean(); // concurrent first request
    throw err;
  }
}

const ownedList = p => [...new Set([...FREE_ITEMS, ...(p?.owned || [])])];
const mazeList = p => MAZE_IDS.filter(id => FREE_MAZES.includes(id) || (p?.unlockedMazes || []).includes(id));
const perMaze = obj => Object.fromEntries(MAZE_IDS.map(id => [id, obj?.[id] || 0]));

function profileView(cp, points) {
  return {
    points: points || 0,
    best: perMaze(cp?.best),
    bestLevel: perMaze(cp?.bestLevel),
    owned: ownedList(cp),
    equipped: { skin: cp?.equipped?.skin || DEFAULT_EQUIPPED.skin, theme: cp?.equipped?.theme || DEFAULT_EQUIPPED.theme },
    unlockedMazes: mazeList(cp),
    gamesPlayed: cp?.gamesPlayed || 0,
    lives: startLivesFor(cp?.owned || []), // starting lives with the upgrades owned
  };
}

/** Leaderboard name, never an email or id: "First L." or "Player 1a2b". */
async function playerName(user) {
  try {
    const u = await mongoose.connection.collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(user) }, { projection: { name: 1 } });
    return displayName(u || { _id: user });
  } catch {
    return displayName({ _id: user });
  }
}

const expired = (session, now = Date.now()) => now - new Date(session.startedAt).getTime() > SESSION_TTL_MS;

const handle = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error(`[Chase] ${req.method} ${req.path} error:`, err.message);
    if (!res.headersSent) fail(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
  }
};

// 1. Config: settings and catalog.
router.get('/config', handle(async (req, res) => {
  res.json({ success: true, config: await buildChaseConfig() });
}));

// 2. Profile (created lazily). Points come from the shared Play Points wallet.
router.get('/profile/:userId', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const [cp, wallet] = await Promise.all([ensureChaseProfile(user), ensurePointsProfile(user)]);
  res.json({ success: true, profile: profileView(cp, wallet?.points) });
}));

// 3. Start a game in a maze.
router.post('/start', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const settings = await getChaseSettings();
  if (!settings.enabled) return fail(res, 403, 'CHASE_DISABLED', 'Bit Chase is currently unavailable.');
  const maze = req.body?.maze == null ? DEFAULT_MAZE : req.body.maze;
  if (!MAZE_IDS.includes(maze)) return fail(res, 400, 'BAD_MAZE', 'Unknown maze.');
  const cp = await ensureChaseProfile(user);
  if (!FREE_MAZES.includes(maze) && !(cp.unlockedMazes || []).includes(maze)) return fail(res, 403, 'MAZE_LOCKED', 'This maze is locked.');
  const lives = startLivesFor(cp.owned || []);
  const seed = crypto.randomInt(0, 2 ** 31); // non-negative, fits a signed 32-bit int
  const session = await ChaseSession.create({ user, maze, seed, lives, startedAt: new Date() });
  res.json({ success: true, session_id: String(session._id), seed, lives, startedAt: session.startedAt.toISOString() });
}));

/**
 * `expect` (optional, from the app): how many paid top-ups the session should
 * have after this purchase. With it a retried request (response lost, e.g. a
 * timeout after the server charged) is answered as already done instead of
 * charging a second slot. Without it: first free slot, as before.
 */
// 4. Extra life: method "ad" (optional video, free, once per game) or
//    "points" (paid with Play Points, up to MAX_BOUGHT_LIVES_PER_SESSION).
router.post('/continue', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) return fail(res, 400, 'BAD_REQUEST', 'user_id and session_id are required.');
  const method = req.body?.method == null ? 'ad' : req.body.method;
  if (method !== 'ad' && method !== 'points') return fail(res, 400, 'BAD_METHOD', 'method must be "ad" or "points".');
  const session = await ChaseSession.findOne({ _id: sessionId, user }).lean();
  if (!session) return fail(res, 404, 'SESSION_NOT_FOUND', 'Game not found.');
  if (session.ended) return fail(res, 409, 'SESSION_ENDED', 'This game has already ended.');
  if (expired(session)) return fail(res, 410, 'SESSION_EXPIRED', 'This game has expired.');
  if (method === 'points') {
    const { lifePrice } = await getChaseSettings();
    // Reserve the slot first (only MAX can win), then charge; give the slot back if the points aren't there.
    const expect = Number.isInteger(req.body?.expect) ? req.body.expect : null;
    const slot = expect == null ? { $lt: MAX_BOUGHT_LIVES_PER_SESSION } : (expect >= 1 && expect <= MAX_BOUGHT_LIVES_PER_SESSION ? expect - 1 : -1);
    const reserved = await ChaseSession.findOneAndUpdate(
      { _id: sessionId, user, ended: false, boughtLives: slot },
      { $inc: { boughtLives: 1 } },
      { new: true, lean: true },
    );
    if (!reserved) {
      if (expect != null) {
        const cur = await ChaseSession.findById(sessionId, { boughtLives: 1 }).lean();
        if ((cur?.boughtLives || 0) >= expect) {
          const w = await ensurePointsProfile(user);
          return res.json({ success: true, method, balance: w?.points || 0, price: lifePrice, boughtLives: cur.boughtLives, duplicate: true });
        }
      }
      return fail(res, 409, 'NO_LIVES_LEFT', `You can buy up to ${MAX_BOUGHT_LIVES_PER_SESSION} extra lives per game.`);
    }
    let balance;
    try {
      balance = await spendPoints(user, lifePrice);
    } catch (err) {
      await ChaseSession.updateOne({ _id: sessionId }, { $inc: { boughtLives: -1 } }).catch(() => undefined);
      throw err;
    }
    if (balance == null) {
      await ChaseSession.updateOne({ _id: sessionId }, { $inc: { boughtLives: -1 } });
      return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points');
    }
    return res.json({ success: true, method, balance, price: lifePrice, boughtLives: reserved.boughtLives });
  }
  const ok = await ChaseSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false, continues: { $lt: MAX_CONTINUES_PER_SESSION } },
    { $inc: { continues: 1 } },
    { new: true, lean: true },
  );
  if (!ok) return fail(res, 409, 'CONTINUE_USED', 'Extra life already used for this game.');
  res.json({ success: true, method });
}));

/** First /end result of a session (waits briefly while a concurrent /end finishes). */
async function repeatResult(sessionId) {
  for (let i = 0; i < 20; i++) {
    const s = await ChaseSession.findById(sessionId, { result: 1 }).lean();
    if (s?.result) return { ...s.result, duplicate: true };
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

// 5. End a game: plausibility check, bests, maze unlocks, Play Points. Idempotent.
router.post('/end', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) return fail(res, 400, 'BAD_REQUEST', 'user_id and session_id are required.');
  const session = await ChaseSession.findOne({ _id: sessionId, user }).lean();
  if (!session) return fail(res, 404, 'SESSION_NOT_FOUND', 'Game not found.');
  if (session.ended) {
    const prev = await repeatResult(sessionId);
    return prev ? res.json(prev) : fail(res, 409, 'END_IN_PROGRESS', 'This game is still being saved. Please retry.');
  }
  const now = new Date();
  if (expired(session, now.getTime())) return fail(res, 410, 'SESSION_EXPIRED', 'This game has expired.');

  const check = checkChaseGame(
    req.body || {}, now.getTime() - new Date(session.startedAt).getTime(), (session.continues || 0) > 0,
    { lives: session.lives || BASE_LIVES, boughtLives: session.boughtLives || 0 },
  );
  const claimed = await ChaseSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false },
    { $set: { ended: true, endedAt: now, game: check.game, flagged: !check.ok, flagReason: check.ok ? null : check.reason } },
    { new: true, lean: true },
  );
  if (!claimed) { // a concurrent /end won
    const prev = await repeatResult(sessionId);
    return prev ? res.json(prev) : fail(res, 409, 'END_IN_PROGRESS', 'This game is still being saved. Please retry.');
  }

  const { maze } = session;
  let credited = false;
  try {
    let result;
    if (!check.ok) {
      console.warn(`[Chase] user ${user} session ${sessionId} flagged: ${check.reason} ${JSON.stringify(check.game)}`);
      await ensureChaseProfile(user);
      const cp = await ChaseProfile.findOneAndUpdate({ user }, { $inc: { gamesPlayed: 1 } }, { new: true, lean: true });
      const wallet = await ensurePointsProfile(user);
      result = {
        success: true, granted: 0, asked: 0, balance: wallet?.points || 0,
        best: cp?.best?.[maze] || 0, isBest: false, bestLevel: cp?.bestLevel?.[maze] || 0,
        reason: check.reason, unlocked: [], streak_bonus: null,
      };
    } else {
      const { score, level } = check.game;
      const settings = await getChaseSettings();
      const name = await playerName(user);
      await ensureChaseProfile(user);
      const before = await ChaseProfile.findOneAndUpdate(
        { user },
        { $max: { [`best.${maze}`]: score, [`bestLevel.${maze}`]: level }, $inc: { gamesPlayed: 1 }, $set: { name } },
        { new: false, lean: true },
      );
      const prevBest = before?.best?.[maze] || 0;
      const prevLevel = before?.bestLevel?.[maze] || 0;
      const isBest = score > prevBest;

      const unlocked = [];
      const nm = nextMaze(maze);
      if (nm && level >= nm.unlockLevel) {
        const u = await ChaseProfile.updateOne({ user, unlockedMazes: { $ne: nm.id } }, { $addToSet: { unlockedMazes: nm.id } });
        if (u.modifiedCount) unlocked.push(nm.id);
      }
      await ChaseScore.create({ user, name, maze, score, level, day: utcDay(now), week: isoWeek(now), at: now });

      const asked = chasePoints({ score, isBest }, settings);
      const mining = await UserMiningDetail.findOne({ user }, { offset: 1 }).lean();
      const today = requestDayString({ local_time: req.body?.local_time, offset: req.body?.offset, storedOffset: mining?.offset }, user);
      const c = await creditGamePoints({ user, points: asked, today, maxPerClaim: settings.maxPointsPerGame });
      credited = true;
      if (c.granted < asked) console.warn(`[Chase] user ${user}: asked ${asked}, granted ${c.granted} (${c.reason})`);
      // Never throws: a logging problem must not undo the credit.
      const streakBonus = c.granted > 0
        ? await recordGamePoints({ userId: user, points: c.granted, day: c.day, source: 'game', game: CHASE_GAME_NAME })
        : null;
      result = {
        success: true,
        granted: c.granted,
        asked,
        balance: c.balance + (streakBonus?.points || 0),
        best: Math.max(prevBest, score),
        isBest,
        bestLevel: Math.max(prevLevel, level),
        reason: c.reason,
        unlocked,
        streak_bonus: streakBonus,
      };
    }
    await ChaseSession.updateOne({ _id: sessionId }, { $set: { result } });
    res.json(result);
  } catch (err) {
    // Nothing was credited yet: reopen the game so the app's retry can end it.
    if (!credited) await ChaseSession.updateOne({ _id: sessionId, result: null }, { $set: { ended: false, endedAt: null } }).catch(() => undefined);
    throw err;
  }
}));

// 6. Shop: spend Play Points on a skin, theme, maze unlock or life upgrade.
router.post('/shop/buy', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const found = findChaseItem(req.body?.item);
  if (!found) return fail(res, 400, 'UNKNOWN_ITEM', 'Unknown item.');
  const { kind, item } = found;
  const field = kind === 'maze' ? 'unlockedMazes' : 'owned';
  const value = item.id;
  if (item.price <= 0) return fail(res, 409, 'ALREADY_OWNED', 'You already own this item.');
  const [current] = await Promise.all([ensureChaseProfile(user), ensurePointsProfile(user)]);
  if (kind === 'upgrade' && item.requires && !(current?.owned || []).includes(item.requires)) {
    return fail(res, 409, 'NEEDS_PREVIOUS', 'Buy the previous upgrade first.');
  }

  // Reserve the item first (only one concurrent buy can add it), then take
  // the points with a balance guard; give the item back if the points aren't there.
  const reserved = await ChaseProfile.findOneAndUpdate(
    { user, [field]: { $ne: value } },
    { $addToSet: { [field]: value } },
    { new: true, lean: true },
  );
  if (!reserved) return fail(res, 409, 'ALREADY_OWNED', kind === 'maze' ? 'This maze is already unlocked.' : 'You already own this item.');
  let wallet;
  try {
    wallet = await RunnerProfile.findOneAndUpdate(
      { user, points: { $gte: item.price } },
      { $inc: { points: -item.price } },
      { new: true, lean: true, projection: { points: 1 } },
    );
  } catch (err) {
    await ChaseProfile.updateOne({ user }, { $pull: { [field]: value } }).catch(() => undefined);
    throw err;
  }
  if (!wallet) {
    await ChaseProfile.updateOne({ user }, { $pull: { [field]: value } });
    return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points');
  }
  res.json({
    success: true, balance: wallet.points, owned: ownedList(reserved), unlockedMazes: mazeList(reserved),
    lives: startLivesFor(reserved.owned || []),
  });
}));

// 7. Equip an owned skin and/or theme.
router.post('/equip', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const { skin, theme } = req.body || {};
  if (skin == null && theme == null) return fail(res, 400, 'BAD_REQUEST', 'skin or theme is required.');
  const set = {};
  const paid = [];
  for (const [slot, id] of [['skin', skin], ['theme', theme]]) {
    if (id == null) continue;
    const found = findChaseItem(id);
    if (!found || found.kind !== slot) return fail(res, 400, 'UNKNOWN_ITEM', `Unknown ${slot}.`);
    set[`equipped.${slot}`] = id;
    if (!FREE_ITEMS.includes(id)) paid.push(id);
  }
  await ensureChaseProfile(user);
  const filter = paid.length ? { user, owned: { $all: paid } } : { user };
  const cp = await ChaseProfile.findOneAndUpdate(filter, { $set: set }, { new: true, lean: true });
  if (!cp) return fail(res, 403, 'NOT_OWNED', 'You do not own this item.');
  res.json({ success: true, equipped: { skin: cp.equipped.skin, theme: cp.equipped.theme } });
}));

// 8. Leaderboard: best score per player for a maze, daily / weekly / all-time.
function periodMatch(period, now = new Date()) {
  if (period === 'weekly') return { week: isoWeek(now) };
  if (period === 'daily') return { day: utcDay(now) };
  return {};
}

async function topFor(maze, period) {
  const rows = await ChaseScore.aggregate([
    { $match: { maze, ...periodMatch(period) } },
    { $sort: { score: -1, at: 1 } },
    { $group: { _id: '$user', score: { $first: '$score' }, level: { $first: '$level' }, name: { $first: '$name' }, at: { $first: '$at' } } },
    { $sort: { score: -1, at: 1 } },
    { $limit: 50 },
  ]);
  return rows.map(r => ({ name: r.name || 'Player', score: r.score, level: r.level || 1 }));
}

async function rankFor(match, score) {
  const r = await ChaseScore.aggregate([
    { $match: match },
    { $group: { _id: '$user', best: { $max: '$score' } } },
    { $match: { best: { $gt: score } } },
    { $count: 'n' },
  ]);
  return (r[0]?.n || 0) + 1;
}

router.get('/leaderboard', handle(async (req, res) => {
  const maze = MAZE_IDS.includes(req.query.maze) ? req.query.maze : DEFAULT_MAZE;
  const period = ['daily', 'weekly', 'all'].includes(req.query.period) ? req.query.period : 'daily';
  const now = new Date();
  const stamp = period === 'weekly' ? isoWeek(now) : period === 'daily' ? utcDay(now) : 'all';
  const top = await cached(`chase:lb:${maze}:${period}:${stamp}`, 30_000, () => topFor(maze, period));
  const user = userIdFrom(req);
  let me = null;
  if (user) {
    const match = { maze, ...periodMatch(period, now) };
    const best = await ChaseScore.findOne({ user, ...match }, { score: 1, level: 1 }).sort({ score: -1, at: 1 }).lean();
    if (best) me = { rank: await rankFor(match, best.score), score: best.score, level: best.level || 1 };
  }
  res.json({ success: true, rows: top.map((r, i) => ({ rank: i + 1, name: r.name, score: r.score, level: r.level })), me });
}));

export default router;
