/**
 * Bit Match (original match-3 puzzle) API, mounted at /api/match.
 *
 * Rewards are Play Points only (helpers/playPoints.js): the one shared wallet
 * is RunnerProfile.points. Every credit goes through creditGamePoints
 * (per-user daily budget) and is logged with recordGamePoints as game
 * 'Bit Match', so it counts for the game streak, the weekly game board and
 * most-played. Never GH/s, BTC, hashpower or balance.
 *
 * The app plays the level; the server checks that a reported result is
 * plausible for the session (helpers/matchRules.js). Implausible results get
 * 0 points, don't unlock levels or stars, and the session is flagged.
 */
import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import MatchProfile from '../../models/MatchProfile.js';
import MatchSession from '../../models/MatchSession.js';
import RunnerProfile from '../../models/RunnerProfile.js';
import UserMiningDetail from '../../models/UserMiningDetails.js';
import { requestDayString } from '../../helpers/clientTime.js';
import { cached } from '../../helpers/ttlCache.js';
import { creditGamePoints, ensurePointsProfile, spendPoints } from '../../helpers/playPoints.js';
import { displayName, recordGamePoints } from '../../helpers/gameEngagement.js';
import { buildMatchConfig, getMatchSettings } from '../../helpers/matchSettings.js';
import {
  MATCH_GAME_NAME, MAX_LEVEL, SESSION_TTL_MS, MAX_AD_CONTINUES, MAX_BOUGHT_MOVES, EXTRA_MOVES, FREE_THEMES, DEFAULT_THEME,
  BOOSTERS, findMatchItem, checkMatchGame, levelDef, starsFor, matchPoints,
} from '../../helpers/matchRules.js';

const router = express.Router();
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });

function userIdFrom(req) {
  const v = req.params.userId ?? req.body?.user_id ?? req.body?.userId ?? req.query?.userId ?? req.query?.user_id;
  return typeof v === 'string' && OBJECT_ID.test(v.trim()) ? v.trim().toLowerCase() : null;
}

function sessionIdFrom(req) {
  const v = req.body?.session_id;
  return typeof v === 'string' && OBJECT_ID.test(v) ? v : null;
}

async function ensureMatchProfile(user) {
  try {
    return await MatchProfile.findOneAndUpdate(
      { user },
      { $setOnInsert: { owned: [], equipped: { theme: DEFAULT_THEME } } },
      { upsert: true, new: true, lean: true },
    );
  } catch (err) {
    if (err.code === 11000) return MatchProfile.findOne({ user }).lean();
    throw err;
  }
}

const ownedList = p => [...new Set([...FREE_THEMES, ...(p?.owned || [])])];
const boosterView = p => Object.fromEntries(BOOSTERS.map(b => [b.id, p?.boosters?.[b.id] || 0]));
function starsList(p) {
  const m = p?.stars || {};
  const get = k => (m instanceof Map ? m.get(k) : m[k]) || 0;
  const top = Math.min(MAX_LEVEL, Math.max(p?.unlocked || 0, ...Object.keys(m instanceof Map ? Object.fromEntries(m) : m).map(Number).filter(Number.isFinite), 0));
  return Array.from({ length: top }, (_, i) => get(String(i + 1)));
}

function profileView(mp, points) {
  return {
    points: points || 0,
    unlocked: mp?.unlocked || 0,
    stars: starsList(mp),
    owned: ownedList(mp),
    equipped: { theme: mp?.equipped?.theme || DEFAULT_THEME },
    boosters: boosterView(mp),
    gamesPlayed: mp?.gamesPlayed || 0,
  };
}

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
    console.error(`[Match] ${req.method} ${req.path} error:`, err.message);
    if (!res.headersSent) fail(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
  }
};

/** An open session of this user (not ended, not expired), or an error already sent. */
async function openSession(req, res) {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) { fail(res, 400, 'BAD_REQUEST', 'user_id and session_id are required.'); return null; }
  const session = await MatchSession.findOne({ _id: sessionId, user }).lean();
  if (!session) { fail(res, 404, 'SESSION_NOT_FOUND', 'Level not found.'); return null; }
  if (session.ended) { fail(res, 409, 'SESSION_ENDED', 'This level has already ended.'); return null; }
  if (expired(session)) { fail(res, 410, 'SESSION_EXPIRED', 'This level has expired.'); return null; }
  return { user, sessionId, session };
}

// 1. Config.
router.get('/config', handle(async (req, res) => {
  res.json({ success: true, config: await buildMatchConfig() });
}));

// 2. Profile (created lazily). Points come from the shared Play Points wallet.
router.get('/profile/:userId', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const [mp, wallet] = await Promise.all([ensureMatchProfile(user), ensurePointsProfile(user)]);
  res.json({ success: true, profile: profileView(mp, wallet?.points) });
}));

// 3. Start a level (any level up to the next uncleared one).
router.post('/start', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const settings = await getMatchSettings();
  if (!settings.enabled) return fail(res, 403, 'MATCH_DISABLED', 'Bit Match is currently unavailable.');
  const level = req.body?.level;
  if (!Number.isInteger(level) || level < 1 || level > MAX_LEVEL) return fail(res, 400, 'BAD_LEVEL', 'Unknown level.');
  const mp = await ensureMatchProfile(user);
  if (level > (mp.unlocked || 0) + 1) return fail(res, 403, 'LEVEL_LOCKED', 'This level is locked.');
  const seed = crypto.randomInt(0, 2 ** 31);
  const session = await MatchSession.create({ user, level, seed, startedAt: new Date() });
  res.json({ success: true, session_id: String(session._id), seed, level: levelDef(level), startedAt: session.startedAt.toISOString() });
}));

/**
 * `expect` (optional, from the app): how many paid top-ups the session should
 * have after this purchase. With it a retried request (response lost, e.g. a
 * timeout after the server charged) is answered as already done instead of
 * charging a second slot. Without it: first free slot, as before.
 */
// 4. +5 moves: method "ad" (optional video, once per level) or "points" (paid, up to MAX_BOUGHT_MOVES).
router.post('/continue', handle(async (req, res) => {
  const method = req.body?.method == null ? 'ad' : req.body.method;
  if (method !== 'ad' && method !== 'points') return fail(res, 400, 'BAD_METHOD', 'method must be "ad" or "points".');
  const open = await openSession(req, res);
  if (!open) return;
  const { user, sessionId } = open;
  if (method === 'ad') {
    const ok = await MatchSession.findOneAndUpdate(
      { _id: sessionId, user, ended: false, continues: { $lt: MAX_AD_CONTINUES } },
      { $inc: { continues: 1 } },
      { new: true, lean: true },
    );
    if (!ok) return fail(res, 409, 'CONTINUE_USED', 'Extra moves from the video already used for this level.');
    return res.json({ success: true, method, moves: EXTRA_MOVES });
  }
  const { movesPrice } = await getMatchSettings();
  const expect = Number.isInteger(req.body?.expect) ? req.body.expect : null;
  const slot = expect == null ? { $lt: MAX_BOUGHT_MOVES } : (expect >= 1 && expect <= MAX_BOUGHT_MOVES ? expect - 1 : -1);
  const reserved = await MatchSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false, boughtMoves: slot },
    { $inc: { boughtMoves: 1 } },
    { new: true, lean: true },
  );
  if (!reserved) {
    if (expect != null) {
      const cur = await MatchSession.findById(sessionId, { boughtMoves: 1 }).lean();
      if ((cur?.boughtMoves || 0) >= expect) {
        const w = await ensurePointsProfile(user);
        return res.json({ success: true, method, balance: w?.points || 0, price: movesPrice, boughtMoves: cur.boughtMoves, duplicate: true, moves: EXTRA_MOVES });
      }
    }
    return fail(res, 409, 'NO_MOVES_LEFT', `You can buy extra moves up to ${MAX_BOUGHT_MOVES} times per level.`);
  }
  let balance;
  try {
    balance = await spendPoints(user, movesPrice);
  } catch (err) {
    await MatchSession.updateOne({ _id: sessionId }, { $inc: { boughtMoves: -1 } }).catch(() => undefined);
    throw err;
  }
  if (balance == null) {
    await MatchSession.updateOne({ _id: sessionId }, { $inc: { boughtMoves: -1 } });
    return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points');
  }
  res.json({ success: true, method, moves: EXTRA_MOVES, balance, price: movesPrice });
}));

// 5. Spend one owned booster in an open level.
router.post('/booster', handle(async (req, res) => {
  const booster = BOOSTERS.find(b => b.id === req.body?.booster);
  if (!booster) return fail(res, 400, 'UNKNOWN_BOOSTER', 'Unknown booster.');
  const open = await openSession(req, res);
  if (!open) return;
  const { user, sessionId } = open;
  // Count it on the still-open level first (so a booster racing /end is never
  // spent without being counted), then take it from the profile; undo if none.
  const counted = await MatchSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false }, { $inc: { boostersUsed: 1 } }, { new: true, lean: true },
  );
  if (!counted) return fail(res, 409, 'SESSION_ENDED', 'This level has already ended.');
  let mp;
  try {
    mp = await MatchProfile.findOneAndUpdate(
      { user, [`boosters.${booster.id}`]: { $gte: 1 } },
      { $inc: { [`boosters.${booster.id}`]: -1 } },
      { new: true, lean: true },
    );
  } catch (err) {
    await MatchSession.updateOne({ _id: sessionId }, { $inc: { boostersUsed: -1 } }).catch(() => undefined);
    throw err;
  }
  if (!mp) {
    await MatchSession.updateOne({ _id: sessionId }, { $inc: { boostersUsed: -1 } });
    return fail(res, 400, 'NO_BOOSTER', `You have no ${booster.name} left.`);
  }
  res.json({ success: true, boosters: boosterView(mp) });
}));

async function repeatResult(sessionId) {
  for (let i = 0; i < 20; i++) {
    const s = await MatchSession.findById(sessionId, { result: 1 }).lean();
    if (s?.result) return { ...s.result, duplicate: true };
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

// 6. End a level: plausibility, stars, unlock, Play Points. Idempotent.
router.post('/end', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) return fail(res, 400, 'BAD_REQUEST', 'user_id and session_id are required.');
  const session = await MatchSession.findOne({ _id: sessionId, user }).lean();
  if (!session) return fail(res, 404, 'SESSION_NOT_FOUND', 'Level not found.');
  if (session.ended) {
    const prev = await repeatResult(sessionId);
    return prev ? res.json(prev) : fail(res, 409, 'END_IN_PROGRESS', 'This level is still being saved. Please retry.');
  }
  const now = new Date();
  if (expired(session, now.getTime())) return fail(res, 410, 'SESSION_EXPIRED', 'This level has expired.');

  const check = checkMatchGame(req.body || {}, now.getTime() - new Date(session.startedAt).getTime(), session);
  const claimed = await MatchSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false },
    { $set: { ended: true, endedAt: now, game: check.game, flagged: !check.ok, flagReason: check.ok ? null : check.reason } },
    { new: true, lean: true },
  );
  if (!claimed) {
    const prev = await repeatResult(sessionId);
    return prev ? res.json(prev) : fail(res, 409, 'END_IN_PROGRESS', 'This level is still being saved. Please retry.');
  }

  const { level } = session;
  let credited = false;
  try {
    let result;
    await ensureMatchProfile(user);
    if (!check.ok || !check.game.won) {
      if (!check.ok) console.warn(`[Match] user ${user} session ${sessionId} flagged: ${check.reason} ${JSON.stringify(check.game)}`);
      await MatchProfile.updateOne({ user }, { $inc: { gamesPlayed: 1 } });
      const wallet = await ensurePointsProfile(user);
      result = {
        success: true, granted: 0, asked: 0, balance: wallet?.points || 0, stars: 0, unlockedNext: false,
        reason: check.ok ? null : check.reason, streak_bonus: null,
      };
    } else {
      const def = levelDef(level);
      const stars = starsFor(check.game.score, def.target);
      const name = await playerName(user);
      const before = await MatchProfile.findOneAndUpdate(
        { user },
        { $max: { [`stars.${level}`]: stars }, $inc: { gamesPlayed: 1 }, $set: { name } },
        { new: false, lean: true },
      );
      const prevStars = (before?.stars instanceof Map ? before.stars.get(String(level)) : before?.stars?.[String(level)]) || 0;
      const firstClear = prevStars === 0;
      if (stars > prevStars) {
        // keep the leaderboard total in step (recomputed from the map, so it never drifts)
        const now2 = await MatchProfile.findOne({ user }, { stars: 1 }).lean();
        const total = Object.values(now2?.stars || {}).reduce((a, b) => a + (Number(b) || 0), 0);
        await MatchProfile.updateOne({ user }, { $set: { totalStars: total, starsAt: now } });
      }
      const u = await MatchProfile.updateOne({ user, unlocked: level - 1 }, { $set: { unlocked: level } });
      const settings = await getMatchSettings();
      const asked = matchPoints({ won: true, stars, firstClear }, settings);
      const mining = await UserMiningDetail.findOne({ user }, { offset: 1 }).lean();
      const today = requestDayString({ local_time: req.body?.local_time, offset: req.body?.offset, storedOffset: mining?.offset }, user);
      const c = await creditGamePoints({ user, points: asked, today, maxPerClaim: settings.maxPointsPerGame });
      credited = true;
      const streakBonus = c.granted > 0
        ? await recordGamePoints({ userId: user, points: c.granted, day: c.day, source: 'game', game: MATCH_GAME_NAME })
        : null;
      result = {
        success: true, granted: c.granted, asked, balance: c.balance + (streakBonus?.points || 0),
        stars, unlockedNext: u.modifiedCount > 0, reason: c.reason, streak_bonus: streakBonus,
      };
    }
    await MatchSession.updateOne({ _id: sessionId }, { $set: { result } });
    res.json(result);
  } catch (err) {
    if (!credited) await MatchSession.updateOne({ _id: sessionId, result: null }, { $set: { ended: false, endedAt: null } }).catch(() => undefined);
    throw err;
  }
}));

// 7. Leaderboard: players by total stars, then highest level cleared.
router.get('/leaderboard', handle(async (req, res) => {
  const top = await cached('match:lb', 30_000, () => MatchProfile.find(
    { totalStars: { $gt: 0 } }, { name: 1, totalStars: 1, unlocked: 1 },
  ).sort({ totalStars: -1, unlocked: -1, starsAt: 1 }).limit(50).lean());
  const user = userIdFrom(req);
  let me = null;
  if (user) {
    const mp = await MatchProfile.findOne({ user }, { totalStars: 1, unlocked: 1 }).lean();
    if (mp && mp.totalStars > 0) {
      const ahead = await MatchProfile.countDocuments({
        $or: [{ totalStars: { $gt: mp.totalStars } }, { totalStars: mp.totalStars, unlocked: { $gt: mp.unlocked || 0 } }],
      });
      me = { rank: ahead + 1, stars: mp.totalStars, level: mp.unlocked || 0 };
    }
  }
  res.json({
    success: true,
    rows: top.map((r, i) => ({ rank: i + 1, name: r.name || 'Player', stars: r.totalStars, level: r.unlocked || 0 })),
    me,
  });
}));

// 8. Shop: themes (owned once) and boosters (stack up to max).
router.post('/shop/buy', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const found = findMatchItem(req.body?.item);
  if (!found) return fail(res, 400, 'UNKNOWN_ITEM', 'Unknown item.');
  const { kind, item } = found;
  if (item.price <= 0) return fail(res, 409, 'ALREADY_OWNED', 'You already own this item.');
  await Promise.all([ensureMatchProfile(user), ensurePointsProfile(user)]);

  const filter = kind === 'theme' ? { user, owned: { $ne: item.id } } : { user, [`boosters.${item.id}`]: { $lt: item.max } };
  const take = kind === 'theme' ? { $addToSet: { owned: item.id } } : { $inc: { [`boosters.${item.id}`]: 1 } };
  const undo = kind === 'theme' ? { $pull: { owned: item.id } } : { $inc: { [`boosters.${item.id}`]: -1 } };
  const reserved = await MatchProfile.findOneAndUpdate(filter, take, { new: true, lean: true });
  if (!reserved) return kind === 'theme' ? fail(res, 409, 'ALREADY_OWNED', 'You already own this item.') : fail(res, 409, 'MAX_STACK', `You can hold at most ${item.max}.`);
  let wallet;
  try {
    wallet = await RunnerProfile.findOneAndUpdate(
      { user, points: { $gte: item.price } },
      { $inc: { points: -item.price } },
      { new: true, lean: true, projection: { points: 1 } },
    );
  } catch (err) {
    await MatchProfile.updateOne({ user }, undo).catch(() => undefined);
    throw err;
  }
  if (!wallet) {
    await MatchProfile.updateOne({ user }, undo);
    return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points');
  }
  const p = kind === 'theme' ? reserved : await MatchProfile.findOne({ user }).lean();
  res.json({ success: true, balance: wallet.points, owned: ownedList(p), boosters: boosterView(p) });
}));

// 9. Equip an owned theme.
router.post('/equip', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const found = findMatchItem(req.body?.theme);
  if (!found || found.kind !== 'theme') return fail(res, 400, 'UNKNOWN_ITEM', 'Unknown theme.');
  const id = found.item.id;
  await ensureMatchProfile(user);
  const filter = FREE_THEMES.includes(id) ? { user } : { user, owned: id };
  const mp = await MatchProfile.findOneAndUpdate(filter, { $set: { 'equipped.theme': id } }, { new: true, lean: true });
  if (!mp) return fail(res, 403, 'NOT_OWNED', 'You do not own this theme.');
  res.json({ success: true, equipped: { theme: mp.equipped.theme } });
}));

export default router;
