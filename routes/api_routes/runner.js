/**
 * Bit Runner (endless runner mini-game) API, mounted at /api/runner.
 *
 * Rewards are Runner Points only. They are never GH/s, BTC, hashpower or
 * balance, never convertible, transferable or purchasable with money, and the
 * same on iOS and Android. Nothing in this file touches a balance or mining
 * model.
 *
 * Every write is a single atomic findOneAndUpdate whose filter carries the
 * guard (points >= price, stage not yet claimed, revive budget left), so
 * repeated or concurrent requests can't credit twice or overspend.
 */
import express from 'express';
import mongoose from 'mongoose';
import RunnerProfile from '../../models/RunnerProfile.js';
import RunnerSession from '../../models/RunnerSession.js';
import RunnerScore from '../../models/RunnerScore.js';
import RunnerBillboard from '../../models/RunnerBillboard.js';
import RunnerAdEvent, { RunnerAdUnique } from '../../models/RunnerAdEvent.js';
import { cached } from '../../helpers/ttlCache.js';
import { trustedDay } from '../../helpers/clientTime.js';
import { displayName } from '../../helpers/gameEngagement.js';
import { buildRunnerConfig, getRunnerSettings } from '../../helpers/runnerSettings.js';
import {
  DEFAULT_OWNED, DEFAULT_EQUIPPED, START_POWERUPS, MAX_REVIVES_PER_SESSION, MAX_AD_REVIVES_PER_SESSION,
  findShopItem, streakBonus, nextStreak, liveStreakCount, checkStageClaim, computeStagePoints,
  plausibleRunResult, parseStage, utcDay, isoWeek, normalizeBillboardEvents,
} from '../../helpers/runnerRules.js';

const router = express.Router();
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });

/** The acting user's id (appUserAuth has already matched it to the token). */
function userIdFrom(req) {
  const v = req.params.userId ?? req.body?.userId ?? req.query?.userId;
  return typeof v === 'string' && OBJECT_ID.test(v.trim()) ? v.trim().toLowerCase() : null;
}

function sessionIdFrom(req) {
  const v = req.body?.sessionId;
  return typeof v === 'string' && OBJECT_ID.test(v) ? v : null;
}

/** The user's local day for the streak (client hints only when plausible). */
function localDay(req) {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  return trustedDay({ local_time: src.local_time, offset: src.offset }).day;
}

async function ensureProfile(user) {
  try {
    return await RunnerProfile.findOneAndUpdate(
      { user },
      { $setOnInsert: { points: 0, owned: DEFAULT_OWNED, equipped: DEFAULT_EQUIPPED } },
      { upsert: true, new: true, lean: true },
    );
  } catch (err) {
    if (err.code === 11000) return RunnerProfile.findOne({ user }).lean(); // concurrent first request
    throw err;
  }
}

function profileView(p, settings, today) {
  const count = liveStreakCount(p.streak, today);
  return {
    points: p.points || 0,
    lifetimePoints: p.lifetimePoints || 0,
    owned: p.owned || DEFAULT_OWNED,
    equipped: { character: p.equipped?.character || 'char_bit', trail: p.equipped?.trail || 'trail_none' },
    powerups: {
      magnet: p.powerups?.magnet || 0,
      shield: p.powerups?.shield || 0,
      headstart: p.powerups?.headstart || 0,
      revive: p.powerups?.revive || 0,
    },
    bestScore: p.bestScore || 0,
    bestStage: p.bestStage || 0,
    totalRuns: p.totalRuns || 0,
    streak: { count, bonus: streakBonus(count, settings) },
  };
}

const assetBase = req => process.env.RUNNER_ASSET_BASE_URL || `${req.protocol}://${req.get('host')}`;

const handle = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error(`[Runner] ${req.method} ${req.path} error:`, err.message);
    if (!res.headersSent) fail(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
  }
};

// 1. Config: settings, shop catalog and the live billboard per stage.
router.get('/config', handle(async (req, res) => {
  res.json(await buildRunnerConfig(assetBase(req)));
}));

// 2. Profile (created lazily).
router.get('/profile/:userId', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const [settings, p] = await Promise.all([getRunnerSettings(), ensureProfile(user)]);
  res.json({ success: true, profile: profileView(p, settings, localDay(req)) });
}));

// 3. Start a run: consume chosen powerups, advance the daily streak.
router.post('/start', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  const settings = await getRunnerSettings();
  if (!settings.enabled) return fail(res, 403, 'RUNNER_DISABLED', 'Bit Runner is currently unavailable.');

  let p = await ensureProfile(user);
  const today = localDay(req);
  const next = nextStreak(p.streak, today);
  if (next.changed) {
    p = await RunnerProfile.findOneAndUpdate(
      { user },
      { $set: { 'streak.count': next.count, 'streak.lastDay': next.lastDay } },
      { new: true, lean: true },
    );
  }

  const want = [...new Set((Array.isArray(req.body?.use) ? req.body.use : []).filter(x => START_POWERUPS.includes(x)))];
  const used = [];
  for (const id of want) {
    const r = await RunnerProfile.findOneAndUpdate(
      { user, [`powerups.${id}`]: { $gte: 1 } },
      { $inc: { [`powerups.${id}`]: -1 } },
      { new: true, lean: true },
    );
    if (r) { used.push(id); p = r; }
  }

  const bonus = streakBonus(next.count, settings);
  const platform = ['ios', 'android'].includes(req.body?.platform) ? req.body.platform : '';
  const session = await RunnerSession.create({ user, platform, used, streakCount: next.count, streakBonus: bonus });
  res.json({
    success: true,
    sessionId: String(session._id),
    used,
    streak: { count: next.count, bonus },
    profile: profileView(p, settings, today),
  });
}));

const claimResult = (claim, totalPoints) => ({
  success: true,
  stage: claim.stage,
  points: claim.points,
  breakdown: claim.breakdown || { coins: claim.coins, boxes: claim.boxes, stageBonus: 0, streakBonus: 0 },
  totalPoints,
});

// 4. Claim a cleared stage.
router.post('/stage', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) return fail(res, 400, 'BAD_REQUEST', 'userId and sessionId are required.');
  const settings = await getRunnerSettings();
  const session = await RunnerSession.findOne({ _id: sessionId, user }).lean();
  const now = new Date();
  const check = checkStageClaim(session, req.body?.stage, now, settings);
  if (check.duplicate) {
    const p = await RunnerProfile.findOne({ user }, { points: 1 }).lean();
    return res.json(claimResult(check.duplicate, p?.points || 0));
  }
  if (!check.ok) return fail(res, check.status, check.code, check.message, check.waitSec ? { waitSec: check.waitSec } : {});

  const { points, breakdown } = computeStagePoints(
    { stage: check.stage, coins: req.body?.coins, boxes: req.body?.boxes, bonus: session.streakBonus },
    settings,
  );
  const claim = { stage: check.stage, at: now, coins: breakdown.coins, boxes: breakdown.boxes, points, breakdown, doubled: false };
  // The $size guard makes the push happen once, in order, even under races.
  const updated = await RunnerSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false, stageClaims: { $size: check.stage - 1 } },
    { $push: { stageClaims: claim } },
    { new: true, lean: true },
  );
  if (!updated) {
    const again = await RunnerSession.findOne({ _id: sessionId, user }).lean();
    const dup = again?.stageClaims?.find(c => c.stage === check.stage);
    if (dup) {
      const p = await RunnerProfile.findOne({ user }, { points: 1 }).lean();
      return res.json(claimResult(dup, p?.points || 0));
    }
    return fail(res, 409, again?.ended ? 'SESSION_ENDED' : 'STAGE_OUT_OF_ORDER', 'Stage could not be claimed.');
  }
  await ensureProfile(user);
  const p = await RunnerProfile.findOneAndUpdate(
    { user },
    { $inc: { points, lifetimePoints: points } },
    { new: true, lean: true, projection: { points: 1 } },
  );
  res.json(claimResult(claim, p.points));
}));

// 5. Double a claimed stage's points once (after an optional rewarded ad).
router.post('/double', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  const stage = parseStage(req.body?.stage);
  if (!user || !sessionId || !stage) return fail(res, 400, 'BAD_REQUEST', 'userId, sessionId and stage are required.');
  const before = await RunnerSession.findOneAndUpdate(
    { _id: sessionId, user, stageClaims: { $elemMatch: { stage, doubled: false } } },
    { $set: { 'stageClaims.$.doubled': true } },
    { new: false, lean: true },
  );
  if (!before) return fail(res, 409, 'NOT_DOUBLEABLE', 'This stage is not claimed or was already doubled.');
  const added = before.stageClaims.find(c => c.stage === stage)?.points || 0;
  const p = await RunnerProfile.findOneAndUpdate(
    { user },
    { $inc: { points: added, lifetimePoints: added } },
    { new: true, lean: true, projection: { points: 1 } },
  );
  res.json({ success: true, added, totalPoints: p?.points || 0 });
}));

// 6. Revive: by item (consumes one revive), by ad (once per run) or paid
//    with Play Points on the spot (the Revive item's shop price). Max 2 per run.
router.post('/revive', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  const method = req.body?.method;
  if (!user || !sessionId || !['item', 'ad', 'points'].includes(method)) return fail(res, 400, 'BAD_REQUEST', 'userId, sessionId and method are required.');

  // `expect` (optional): revivesUsed after this revive; a retried paid revive
  // whose first response was lost is answered as done instead of charged twice.
  const expect = Number.isInteger(req.body?.expect) ? req.body.expect : null;
  const filter = {
    _id: sessionId, user, ended: false,
    revivesUsed: expect == null ? { $lt: MAX_REVIVES_PER_SESSION } : (expect >= 1 && expect <= MAX_REVIVES_PER_SESSION ? expect - 1 : -1),
  };
  const inc = { revivesUsed: 1 };
  if (method === 'ad') { filter.adRevivesUsed = { $lt: MAX_AD_REVIVES_PER_SESSION }; inc.adRevivesUsed = 1; }
  const reserved = await RunnerSession.findOneAndUpdate(filter, { $inc: inc }, { new: true, lean: true });
  if (!reserved) {
    if (expect != null && method === 'points') {
      const cur = await RunnerSession.findById(sessionId, { revivesUsed: 1 }).lean();
      if ((cur?.revivesUsed || 0) >= expect) {
        const settings = await getRunnerSettings();
        const prof = await ensureProfile(user);
        return res.json({ success: true, powerups: profileView(prof, settings, null).powerups, totalPoints: prof?.points || 0, duplicate: true });
      }
    }
    return fail(res, 409, 'REVIVE_NOT_ALLOWED', 'No revives left for this run.');
  }

  let p;
  if (method === 'item') {
    p = await RunnerProfile.findOneAndUpdate(
      { user, 'powerups.revive': { $gte: 1 } },
      { $inc: { 'powerups.revive': -1 } },
      { new: true, lean: true },
    );
    if (!p) {
      await RunnerSession.updateOne({ _id: sessionId }, { $inc: { revivesUsed: -1 } }); // give the slot back
      return fail(res, 400, 'NO_REVIVE_ITEM', 'You have no revive items.');
    }
  } else if (method === 'points') {
    const price = findShopItem('revive')?.item?.price || 0;
    try {
      await ensureProfile(user);
      p = price > 0 ? await RunnerProfile.findOneAndUpdate(
        { user, points: { $gte: price } },
        { $inc: { points: -price } },
        { new: true, lean: true },
      ) : null;
    } catch (err) {
      await RunnerSession.updateOne({ _id: sessionId }, { $inc: { revivesUsed: -1 } }).catch(() => undefined); // give the slot back
      throw err;
    }
    if (!p) {
      await RunnerSession.updateOne({ _id: sessionId }, { $inc: { revivesUsed: -1 } }); // give the slot back
      return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points.');
    }
  } else {
    p = await ensureProfile(user);
  }
  const settings = await getRunnerSettings();
  res.json({ success: true, powerups: profileView(p, settings, null).powerups, totalPoints: p?.points || 0 });
}));

/** Rank of `score` among the best scores per player for a period filter. */
async function rankFor(match, score) {
  const r = await RunnerScore.aggregate([
    { $match: match },
    { $group: { _id: '$user', best: { $max: '$score' } } },
    { $match: { best: { $gt: score } } },
    { $count: 'n' },
  ]);
  return (r[0]?.n || 0) + 1;
}

/**
 * Leaderboard name, never a full name or email: first name + last initial
 * ("Sachin M."), else "Player" + last 4 of the user id (also when the name
 * looks like an email). See helpers/gameEngagement.js displayName.
 */
async function playerName(user) {
  try {
    const u = await mongoose.connection.collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(user) }, { projection: { name: 1 } });
    return displayName(u || { _id: user });
  } catch {
    return displayName({ _id: user });
  }
}

// 7. End a run: store the (clamped) score, update bests. Idempotent.
router.post('/end', handle(async (req, res) => {
  const user = userIdFrom(req);
  const sessionId = sessionIdFrom(req);
  if (!user || !sessionId) return fail(res, 400, 'BAD_REQUEST', 'userId and sessionId are required.');
  const session = await RunnerSession.findOne({ _id: sessionId, user }).lean();
  if (!session) return fail(res, 404, 'SESSION_NOT_FOUND', 'Run not found.');
  const settings = await getRunnerSettings();
  const today = utcDay();

  if (session.ended) {
    const p = await RunnerProfile.findOne({ user }, { bestScore: 1 }).lean();
    const myBest = await RunnerScore.findOne({ user, day: utcDay(session.endedAt || new Date()) }).sort({ score: -1 }).lean();
    const rank = myBest ? await rankFor({ day: myBest.day }, myBest.score) : null;
    return res.json({ success: true, bestScore: p?.bestScore || 0, isBest: !!session.isBest, rank });
  }

  const result = plausibleRunResult(req.body || {}, (session.stageClaims || []).length, settings);
  const now = new Date();
  const ended = await RunnerSession.findOneAndUpdate(
    { _id: sessionId, user, ended: false },
    { $set: { ended: true, endedAt: now, ...result } },
    { new: true, lean: true },
  );
  if (!ended) { // a concurrent /end won; answer like a repeat
    const p = await RunnerProfile.findOne({ user }, { bestScore: 1 }).lean();
    return res.json({ success: true, bestScore: p?.bestScore || 0, isBest: false, rank: await rankFor({ day: today }, result.score) });
  }

  const name = await playerName(user);
  await ensureProfile(user);
  const before = await RunnerProfile.findOneAndUpdate(
    { user },
    { $max: { bestScore: result.score, bestStage: result.stageReached }, $inc: { totalRuns: 1 }, $set: { name } },
    { new: false, lean: true },
  );
  const isBest = result.score > (before?.bestScore || 0);
  if (isBest) await RunnerSession.updateOne({ _id: sessionId }, { $set: { isBest: true } });
  await RunnerScore.create({ user, name, score: result.score, stageReached: result.stageReached, day: today, week: isoWeek(now), at: now });

  const myBestToday = await RunnerScore.findOne({ user, day: today }).sort({ score: -1 }).lean();
  res.json({
    success: true,
    bestScore: Math.max(before?.bestScore || 0, result.score),
    isBest,
    rank: await rankFor({ day: today }, myBestToday?.score ?? result.score),
  });
}));

// 8. Shop: spend Runner Points on cosmetics or consumable powerups.
router.post('/shop/buy', handle(async (req, res) => {
  const user = userIdFrom(req);
  const found = findShopItem(req.body?.itemId);
  if (!user || !found) return fail(res, 400, 'BAD_REQUEST', 'Unknown item.');
  const { kind, item } = found;
  await ensureProfile(user);
  let filter, update;
  if (kind === 'powerup') {
    filter = { user, points: { $gte: item.price }, [`powerups.${item.id}`]: { $lt: item.max } };
    update = { $inc: { points: -item.price, [`powerups.${item.id}`]: 1 } };
  } else {
    filter = { user, points: { $gte: item.price }, owned: { $ne: item.id } };
    update = { $inc: { points: -item.price }, $addToSet: { owned: item.id } };
  }
  const p = await RunnerProfile.findOneAndUpdate(filter, update, { new: true, lean: true });
  if (!p) {
    const cur = await RunnerProfile.findOne({ user }).lean();
    if (kind !== 'powerup' && (cur?.owned || []).includes(item.id)) return fail(res, 409, 'ALREADY_OWNED', 'You already own this item.');
    if (kind === 'powerup' && (cur?.powerups?.[item.id] || 0) >= item.max) return fail(res, 409, 'MAX_STACK', `You can hold at most ${item.max}.`);
    return fail(res, 400, 'INSUFFICIENT_POINTS', 'Not enough Play Points.');
  }
  const settings = await getRunnerSettings();
  res.json({ success: true, profile: profileView(p, settings, localDay(req)) });
}));

// 9. Equip an owned character or trail.
router.post('/equip', handle(async (req, res) => {
  const user = userIdFrom(req);
  const slot = req.body?.slot;
  const found = findShopItem(req.body?.itemId);
  if (!user || !['character', 'trail'].includes(slot) || !found || found.kind !== slot) {
    return fail(res, 400, 'BAD_REQUEST', 'Invalid slot or item.');
  }
  await ensureProfile(user);
  const p = await RunnerProfile.findOneAndUpdate(
    { user, owned: found.item.id },
    { $set: { [`equipped.${slot}`]: found.item.id } },
    { new: true, lean: true },
  );
  if (!p) return fail(res, 403, 'NOT_OWNED', 'You do not own this item.');
  const settings = await getRunnerSettings();
  res.json({ success: true, profile: profileView(p, settings, localDay(req)) });
}));

// 10. Leaderboard: best score per player, daily / weekly / all-time.
async function topFor(period) {
  if (period === 'all') {
    const rows = await RunnerProfile.find({ bestScore: { $gt: 0 } }, { user: 1, name: 1, bestScore: 1, bestStage: 1 })
      .sort({ bestScore: -1, updatedAt: 1 }).limit(50).lean();
    return rows.map(r => ({ user: r.user, name: r.name || 'Player', score: r.bestScore, stageReached: r.bestStage }));
  }
  const match = period === 'weekly' ? { week: isoWeek(new Date()) } : { day: utcDay() };
  const rows = await RunnerScore.aggregate([
    { $match: match },
    { $sort: { score: -1, at: 1 } },
    { $group: { _id: '$user', score: { $first: '$score' }, stageReached: { $first: '$stageReached' }, name: { $first: '$name' }, at: { $first: '$at' } } },
    { $sort: { score: -1, at: 1 } },
    { $limit: 50 },
  ]);
  return rows.map(r => ({ user: r._id, name: r.name || 'Player', score: r.score, stageReached: r.stageReached }));
}

export async function leaderboardTop(period) {
  return cached(`runner:lb:${period}:${period === 'weekly' ? isoWeek(new Date()) : utcDay()}`, 30_000, () => topFor(period));
}

router.get('/leaderboard', handle(async (req, res) => {
  const period = ['daily', 'weekly', 'all'].includes(req.query.period) ? req.query.period : 'daily';
  const user = userIdFrom(req);
  const top = await leaderboardTop(period);
  let me = null;
  if (user) {
    if (period === 'all') {
      const p = await RunnerProfile.findOne({ user }, { bestScore: 1 }).lean();
      if (p?.bestScore > 0) me = { rank: (await RunnerProfile.countDocuments({ bestScore: { $gt: p.bestScore } })) + 1, score: p.bestScore };
    } else {
      const match = period === 'weekly' ? { week: isoWeek(new Date()) } : { day: utcDay() };
      const best = await RunnerScore.findOne({ user, ...match }).sort({ score: -1 }).lean();
      if (best) me = { rank: await rankFor(match, best.score), score: best.score };
    }
  }
  res.json({
    success: true,
    period,
    top: top.map((r, i) => ({ rank: i + 1, name: r.name, score: r.score, stageReached: r.stageReached, isMe: !!user && r.user === user })),
    me,
  });
}));

// 11. Billboard impressions and clicks, batched by the app.
router.post('/billboard-events', handle(async (req, res) => {
  const user = userIdFrom(req);
  if (!user) return fail(res, 400, 'BAD_USER_ID', 'Invalid user id.');
  // Ids that don't belong to any billboard are ignored.
  const known = await cached('runner:billboard-ids', 60_000, async () =>
    new Set((await RunnerBillboard.distinct('_id')).map(id => String(id).toLowerCase())));
  const rows = normalizeBillboardEvents(req.body?.events, known);
  if (rows.length) {
    const day = utcDay();
    await RunnerAdEvent.bulkWrite(rows.map(r => ({
      updateOne: {
        filter: { billboard: new mongoose.Types.ObjectId(r.billboardId), stage: r.stage, day },
        update: { $inc: { impressions: r.impressions, clicks: r.clicks } },
        upsert: true,
      },
    })), { ordered: false });
    await RunnerAdUnique.bulkWrite(rows.map(r => ({
      updateOne: {
        filter: { billboard: new mongoose.Types.ObjectId(r.billboardId), stage: r.stage, day, user },
        update: { $setOnInsert: { user } },
        upsert: true,
      },
    })), { ordered: false }).catch(err => { if (err.code !== 11000) throw err; });
  }
  res.json({ success: true });
}));

export default router;
