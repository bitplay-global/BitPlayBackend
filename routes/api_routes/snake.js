/**
 * Bit Snake (classic grid snake) API, mounted at /api/snake.
 *
 * Rewards are Play Points only (helpers/playPoints.js): the one shared wallet
 * is RunnerProfile.points. Every game credit goes through creditGamePoints
 * (per-user daily budget) and is logged with recordGamePoints as game
 * 'Bit Snake', so it counts for the game streak, the weekly game board and
 * most-played. Never GH/s, BTC, hashpower or balance.
 *
 * The app computes the score; the server only checks that a reported game is
 * plausible for the time the session really ran (helpers/snakeRules.js).
 * Implausible games get 0 points, don't touch best scores or leaderboards,
 * and the session is flagged.
 */
import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import SnakeProfile from '../../models/SnakeProfile.js';
import SnakeSession from '../../models/SnakeSession.js';
import SnakeScore from '../../models/SnakeScore.js';
import RunnerProfile from '../../models/RunnerProfile.js';
import UserMiningDetail from '../../models/UserMiningDetails.js';
import { cached } from '../../helpers/ttlCache.js';
import { requestDayString } from '../../helpers/clientTime.js';
import { creditGamePoints, ensurePointsProfile, spendPoints } from '../../helpers/playPoints.js';
import { displayName, recordGamePoints } from '../../helpers/gameEngagement.js';
import { utcDay, isoWeek } from '../../helpers/runnerRules.js';
import { buildSnakeConfig, getSnakeSettings } from '../../helpers/snakeSettings.js';
import {
  SNAKE_GAME_NAME, MODES, MAZE_IDS, FREE_MAZES, FREE_ITEMS, DEFAULT_EQUIPPED, SESSION_TTL_MS,
  MAX_CONTINUES_PER_SESSION, MAX_BOUGHT_CONTINUES_PER_SESSION, FREE_CONTINUE_UPGRADE, findSnakeItem, nextMaze, bestKey, checkSnakeGame, snakePoints,
} from '../../helpers/snakeRules.js';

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

async function ensureSnakeProfile(user) {
  try {
    return await SnakeProfile.findOneAndUpdate(
      { user },
      { $setOnInsert: { owned: [], unlockedMazes: [...FREE_MAZES], equipped: DEFAULT_EQUIPPED } },
      { upsert: true, new: true, lean: true },
    );
  } catch (err) {
    if (err.code === 11000) return SnakeProfile.findOne({ user }).lean(); // concurrent first request
    throw err;
  }
}

const ownedList = p => [...new Set([...FREE_ITEMS, ...(p?.owned || [])])];
const mazeList = p => MAZE_IDS.filter(id => FREE_MAZES.includes(id) || (p?.unlockedMazes || []).includes(id));
const bestOf = (p, mode, maze) => (mode === 'maze' ? p?.best?.maze?.[maze] : p?.best?.[mode]) || 0;

function profileView(sp, points) {
  return {
    points: points || 0,
    best: {
      classic: sp?.best?.classic || 0,
      wrap: sp?.best?.wrap || 0,
      maze: Object.fromEntries(MAZE_IDS.map(id => [id, sp?.best?.maze?.[id] || 0])),
    },
    owned: ownedList(sp),
    equipped: { skin: sp?.equipped?.skin || DEFAULT_EQUIPPED.skin, theme: sp?.equipped?.theme || DEFAULT_EQUIPPED.theme },
    unlockedMazes: mazeList(sp),
    gamesPlayed: sp?.gamesPlayed || 0,
    freeContinue: (sp?.owned || []).includes(FREE_CONTINUE_UPGRADE),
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
    console.error(`[Snake] ${req.method} ${req.path} error:`, err.message);
    if (!res.headersSent) fail(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
  }
};

// 1. Config: settings and catalog.
router.get('/config', handle(async (req, res) => {
  res.json({ success: true, config: await buildSnakeConfig() });
}));

// 2. Profile (created lazily). Points come from the shared Play Points wallet.
router.get('/profile/:userId', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const [sp, wallet] = await Promise.all([ensureSnakeProfile(user), ensurePointsProfile(user)]);
  res.json({ success: true, profile: profileView(sp, wallet?.points) });
}));

// 3. Start a game.
router.post('/start', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const settings = await getSnakeSettings();
  if (!settings.enabled) return fail(res, 403, 'SNAKE_DISABLED', 'Bit Snake is currently unavailable.');
  const mode = req.body?.mode;
  if (!MODES.includes(mode)) return fail(res, 400, 'BAD_MODE', 'Unknown mode.');
  let maze = '';
  if (mode === 'maze') {
    maze = req.body?.maze == null ? 'box' : req.body.maze;
    if (!MAZE_IDS.includes(maze)) return fail(res, 400, 'BAD_MAZE', 'Unknown maze.');
    if (!FREE_MAZES.includes(maze)) {
      const sp = await ensureSnakeProfile(user);
      if (!(sp.unlockedMazes || []).includes(maze)) return fail(res, 403, 'MAZE_LOCKED', 'This maze is locked.');
    }
  }
  const seed = crypto.randomInt(0, 2 ** 31); // non-negative, fits a signed 32-bit int
  const session = await SnakeSession.create({ user, mode, maze, seed, startedAt: new Date() });
  res.json({ success: true, session_id: String(session._id), seed, startedAt: session.startedAt.toISOString() });
}));

/**
 * `expect` (optional, from the app): how many paid top-ups the session should
 * have after this purchase. With it a retried request (response lost, e.g. a
 * timeout after the server charged) is answered as already done instead of
 * charging a second slot. Without it: first free slot, as before.
 */
// 4. Continue after a crash: method "ad" (optional video, once per game),
//    "free" (free-continue upgrade, once per game) or "points" (paid with
//    Play Points, up to MAX_BOUGHT_CONTINUES_PER_SESSION).
router.post('/continue', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) return fail(res, 400, 'BAD_REQUEST', 'user_id and session_id are required.');
  const method = req.body?.method == null ? 'ad' : req.body.method;
  if (!['ad', 'free', 'points'].includes(method)) return fail(res, 400, 'BAD_METHOD', 'method must be "ad", "free" or "points".');
  const session = await SnakeSession.findOne({ _id: sessionId, user }).lean();
  if (!session) return fail(res, 404, 'SESSION_NOT_FOUND', 'Game not found.');
  if (session.ended) return fail(res, 409, 'SESSION_ENDED', 'This game has already ended.');
  if (expired(session)) return fail(res, 410, 'SESSION_EXPIRED', 'This game has expired.');
  if (method === 'free') {
    const sp = await ensureSnakeProfile(user);
    if (!(sp.owned || []).includes(FREE_CONTINUE_UPGRADE)) return fail(res, 403, 'NOT_OWNED', 'You do not own the free-continue upgrade.');
    const okFree = await SnakeSession.findOneAndUpdate(
      { _id: sessionId, user, ended: false, freeContinues: { $lt: 1 } },
      { $inc: { freeContinues: 1 } },
      { new: true, lean: true },
    );
    if (!okFree) return fail(res, 409, 'CONTINUE_USED', 'Free continue already used for this game.');
    return res.json({ success: true, method });
  }
  if (method === 'points') {
    const { continuePrice } = await getSnakeSettings();
    // Reserve the slot first, then charge; give the slot back if the points aren't there.
    const expect = Number.isInteger(req.body?.expect) ? req.body.expect : null;
    const slot = expect == null ? { $lt: MAX_BOUGHT_CONTINUES_PER_SESSION } : (expect >= 1 && expect <= MAX_BOUGHT_CONTINUES_PER_SESSION ? expect - 1 : -1);
    const reserved = await SnakeSession.findOneAndUpdate(
      { _id: sessionId, user, ended: false, boughtContinues: slot },
      { $inc: { boughtContinues: 1 } },
      { new: true, lean: true },
    );
    if (!reserved) {
      if (expect != null) {
        const cur = await SnakeSession.findById(sessionId, { boughtContinues: 1 }).lean();
        if ((cur?.boughtContinues || 0) >= expect) {
          const w = await ensurePointsProfile(user);
          return res.json({ success: true, method, balance: w?.points || 0, price: continuePrice, boughtContinues: cur.boughtContinues, duplicate: true });
        }
      }
      return fail(res, 409, 'NO_CONTINUES_LEFT', `You can buy up to ${MAX_BOUGHT_CONTINUES_PER_SESSION} continues per game.`);
    }
    let balance;
    try {
      balance = await spendPoints(user, continuePrice);
    } catch (err) {
      await SnakeSession.updateOne({ _id: sessionId }, { $inc: { boughtContinues: -1 } }).catch(() => undefined);
      throw err;
    }
    if (balance == null) {
      await SnakeSession.updateOne({ _id: sessionId }, { $inc: { boughtContinues: -1 } });
      return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points');
    }
    return res.json({ success: true, method, balance, price: continuePrice, boughtContinues: reserved.boughtContinues });
  }
  const ok = await SnakeSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false, continues: { $lt: MAX_CONTINUES_PER_SESSION } },
    { $inc: { continues: 1 } },
    { new: true, lean: true },
  );
  if (!ok) return fail(res, 409, 'CONTINUE_USED', 'Continue already used for this game.');
  res.json({ success: true, method });
}));

/** First /end result of a session (waits briefly while a concurrent /end finishes). */
async function repeatResult(sessionId) {
  for (let i = 0; i < 20; i++) {
    const s = await SnakeSession.findById(sessionId, { result: 1 }).lean();
    if (s?.result) return { ...s.result, duplicate: true };
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

// 5. End a game: plausibility check, best scores, maze unlocks, Play Points. Idempotent.
router.post('/end', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) return fail(res, 400, 'BAD_REQUEST', 'user_id and session_id are required.');
  const session = await SnakeSession.findOne({ _id: sessionId, user }).lean();
  if (!session) return fail(res, 404, 'SESSION_NOT_FOUND', 'Game not found.');
  if (session.ended) {
    const prev = await repeatResult(sessionId);
    return prev ? res.json(prev) : fail(res, 409, 'END_IN_PROGRESS', 'This game is still being saved. Please retry.');
  }
  const now = new Date();
  if (expired(session, now.getTime())) return fail(res, 410, 'SESSION_EXPIRED', 'This game has expired.');

  const check = checkSnakeGame(req.body || {}, now.getTime() - new Date(session.startedAt).getTime());
  const continued = req.body?.continued === true;
  const claimed = await SnakeSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false },
    { $set: { ended: true, endedAt: now, game: { ...check.game, continued }, flagged: !check.ok, flagReason: check.ok ? null : check.reason } },
    { new: true, lean: true },
  );
  if (!claimed) { // a concurrent /end won
    const prev = await repeatResult(sessionId);
    return prev ? res.json(prev) : fail(res, 409, 'END_IN_PROGRESS', 'This game is still being saved. Please retry.');
  }

  const { mode, maze } = session;
  let credited = false;
  try {
    let result;
    if (!check.ok) {
      console.warn(`[Snake] user ${user} session ${sessionId} flagged: ${check.reason} ${JSON.stringify(check.game)}`);
      await ensureSnakeProfile(user);
      const sp = await SnakeProfile.findOneAndUpdate({ user }, { $inc: { gamesPlayed: 1 } }, { new: true, lean: true });
      const wallet = await ensurePointsProfile(user);
      result = { success: true, granted: 0, balance: wallet?.points || 0, best: bestOf(sp, mode, maze), isBest: false, reason: check.reason, unlocked: [] };
    } else {
      const { score, food, bonus, stages } = check.game;
      const settings = await getSnakeSettings();
      const key = bestKey(mode, maze);
      const name = await playerName(user);
      await ensureSnakeProfile(user);
      const before = await SnakeProfile.findOneAndUpdate(
        { user },
        { $max: { [key]: score }, $inc: { gamesPlayed: 1 }, $set: { name } },
        { new: false, lean: true },
      );
      const prevBest = bestOf(before, mode, maze);
      const isBest = score > prevBest;

      const unlocked = [];
      const nm = mode === 'maze' ? nextMaze(maze) : null;
      if (nm && score >= nm.unlockScore) {
        const u = await SnakeProfile.updateOne({ user, unlockedMazes: { $ne: nm.id } }, { $addToSet: { unlockedMazes: nm.id } });
        if (u.modifiedCount) unlocked.push(nm.id);
      }
      await SnakeScore.create({ user, name, mode, maze, score, day: utcDay(now), week: isoWeek(now), at: now });

      const asked = snakePoints({ food, bonus, isBest, stages }, settings);
      const mining = await UserMiningDetail.findOne({ user }, { offset: 1 }).lean();
      const today = requestDayString({ local_time: req.body?.local_time, offset: req.body?.offset, storedOffset: mining?.offset }, user);
      const c = await creditGamePoints({ user, points: asked, today, maxPerClaim: settings.maxPointsPerGame });
      credited = true;
      if (c.granted < asked) console.warn(`[Snake] user ${user}: asked ${asked}, granted ${c.granted} (${c.reason})`);
      // Never throws: a logging problem must not undo the credit.
      const streakBonus = c.granted > 0
        ? await recordGamePoints({ userId: user, points: c.granted, day: c.day, source: 'game', game: SNAKE_GAME_NAME })
        : null;
      result = {
        success: true,
        granted: c.granted,
        asked,
        balance: c.balance + (streakBonus?.points || 0),
        best: Math.max(prevBest, score),
        isBest,
        reason: c.reason,
        unlocked,
        streak_bonus: streakBonus,
      };
    }
    await SnakeSession.updateOne({ _id: sessionId }, { $set: { result } });
    res.json(result);
  } catch (err) {
    // Nothing was credited yet: reopen the game so the app's retry can end it.
    if (!credited) await SnakeSession.updateOne({ _id: sessionId, result: null }, { $set: { ended: false, endedAt: null } }).catch(() => undefined);
    throw err;
  }
}));

// 6. Shop: spend Play Points on a skin, theme, maze unlock or upgrade.
router.post('/shop/buy', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const found = findSnakeItem(req.body?.item);
  if (!found) return fail(res, 400, 'UNKNOWN_ITEM', 'Unknown item.');
  const { kind, item } = found;
  const field = kind === 'maze' ? 'unlockedMazes' : 'owned';
  const value = item.id;
  if (item.price <= 0) return fail(res, 409, 'ALREADY_OWNED', 'You already own this item.');
  await Promise.all([ensureSnakeProfile(user), ensurePointsProfile(user)]);

  // Reserve the item first (only one concurrent buy can add it), then take
  // the points with a balance guard; give the item back if the points aren't there.
  const reserved = await SnakeProfile.findOneAndUpdate(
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
    await SnakeProfile.updateOne({ user }, { $pull: { [field]: value } }).catch(() => undefined);
    throw err;
  }
  if (!wallet) {
    await SnakeProfile.updateOne({ user }, { $pull: { [field]: value } });
    return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points');
  }
  res.json({
    success: true, balance: wallet.points, owned: ownedList(reserved), unlockedMazes: mazeList(reserved),
    freeContinue: (reserved.owned || []).includes(FREE_CONTINUE_UPGRADE),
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
    const found = findSnakeItem(id);
    if (!found || found.kind !== slot) return fail(res, 400, 'UNKNOWN_ITEM', `Unknown ${slot}.`);
    set[`equipped.${slot}`] = id;
    if (!FREE_ITEMS.includes(id)) paid.push(id);
  }
  await ensureSnakeProfile(user);
  const filter = paid.length ? { user, owned: { $all: paid } } : { user };
  const sp = await SnakeProfile.findOneAndUpdate(filter, { $set: set }, { new: true, lean: true });
  if (!sp) return fail(res, 403, 'NOT_OWNED', 'You do not own this item.');
  res.json({ success: true, equipped: { skin: sp.equipped.skin, theme: sp.equipped.theme } });
}));

// 8. Leaderboard: best score per player for a mode (and maze), daily / weekly / all-time.
function periodMatch(period, now = new Date()) {
  if (period === 'weekly') return { week: isoWeek(now) };
  if (period === 'daily') return { day: utcDay(now) };
  return {};
}

async function topFor(mode, maze, period) {
  const rows = await SnakeScore.aggregate([
    { $match: { mode, maze, ...periodMatch(period) } },
    { $sort: { score: -1, at: 1 } },
    { $group: { _id: '$user', score: { $first: '$score' }, name: { $first: '$name' }, at: { $first: '$at' } } },
    { $sort: { score: -1, at: 1 } },
    { $limit: 50 },
  ]);
  return rows.map(r => ({ name: r.name || 'Player', score: r.score }));
}

async function rankFor(match, score) {
  const r = await SnakeScore.aggregate([
    { $match: match },
    { $group: { _id: '$user', best: { $max: '$score' } } },
    { $match: { best: { $gt: score } } },
    { $count: 'n' },
  ]);
  return (r[0]?.n || 0) + 1;
}

router.get('/leaderboard', handle(async (req, res) => {
  const mode = MODES.includes(req.query.mode) ? req.query.mode : 'classic';
  const maze = mode === 'maze' ? (MAZE_IDS.includes(req.query.maze) ? req.query.maze : 'box') : '';
  const period = ['daily', 'weekly', 'all'].includes(req.query.period) ? req.query.period : 'daily';
  const now = new Date();
  const stamp = period === 'weekly' ? isoWeek(now) : period === 'daily' ? utcDay(now) : 'all';
  const top = await cached(`snake:lb:${mode}:${maze}:${period}:${stamp}`, 30_000, () => topFor(mode, maze, period));
  const user = userIdFrom(req);
  let me = null;
  if (user) {
    const match = { mode, maze, ...periodMatch(period, now) };
    const best = await SnakeScore.findOne({ user, ...match }, { score: 1 }).sort({ score: -1 }).lean();
    if (best) me = { rank: await rankFor(match, best.score), score: best.score };
  }
  res.json({ success: true, rows: top.map((r, i) => ({ rank: i + 1, name: r.name, score: r.score })), me });
}));

export default router;
