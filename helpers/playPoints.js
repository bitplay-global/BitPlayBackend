/**
 * Play Points: what Game Zone mini-games pay (App Store 3.1.5(v)).
 *
 * Play Points have no cash value. They can't be converted to GH/s, BTC or
 * balance, can't be transferred and can't be bought; they are spent in the
 * Bit Runner shop and count for the game leaderboards. The wallet is
 * RunnerProfile.points, the same balance Bit Runner pays into.
 *
 * Mini-game wins are capped per claim (MAX_POINTS_PER_CLAIM) and per user's
 * local day (maxGamePointsPerDay). The day only moves forward, like the GH/s
 * budget in helpers/rewardGrants.js (same dayCounter), so moving the phone's
 * clock or timezone back can't open a second "today".
 *
 * Old app builds still claim GH/s through POST /api/user_mining until
 * GAME_GH_CUTOFF is switched on (helpers/rewardGrants.js).
 */
import RunnerProfile from '../models/RunnerProfile.js';
import { dayCounter } from './rewardGrants.js';
import { DEFAULT_OWNED, DEFAULT_EQUIPPED } from './runnerRules.js';

/** Converts an old GH/s game reward to points (trading, leaderboard score). */
export const POINTS_PER_GH = 10;
export const MAX_POINTS_PER_CLAIM = 100;
/** Game streak bonus in Play Points, by cycle day (replaces GAME_STREAK_BONUS GH/s). */
export const GAME_STREAK_BONUS_POINTS = { 3: 100, 5: 200, 7: 300 };

/** Play Points one user can collect from mini-games in one local day. */
export function maxGamePointsPerDay() {
  const v = Number(process.env.MAX_GAME_POINTS_PER_DAY);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 5000;
}

/** Leaderboard score for a mix of GH/s-era and Play Points wins. */
export const gameScore = (points, gh) => Math.round((Number(points) || 0) + (Number(gh) || 0) * POINTS_PER_GH);

/**
 * Pure: how many of `requested` points to grant against the stored budget.
 * @returns {{ day:string, used:number, granted:number, reason:string|null }}
 */
export function decidePoints(requested, profile, today, maxPerClaim = MAX_POINTS_PER_CLAIM) {
  const { day, used } = dayCounter(profile?.gamePointsDay, profile?.gamePointsToday, today);
  const want = Math.max(0, Math.floor(Number(requested) || 0));
  const remaining = Math.max(0, maxGamePointsPerDay() - used);
  const granted = Math.min(want, maxPerClaim, remaining);
  let reason = null;
  if (granted < want) {
    reason = remaining <= 0 || remaining < Math.min(want, maxPerClaim)
      ? 'daily Play Points limit reached'
      : `more than the largest game reward (${maxPerClaim})`;
  }
  return { day, used, granted, reason };
}

export async function ensurePointsProfile(user) {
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

/**
 * Spends `amount` Play Points from the shared wallet if the balance covers it.
 * Atomic (balance guard in the filter), so two concurrent spends can't take
 * the wallet below zero.
 * @returns {Promise<number|null>} the new balance, or null when there aren't enough points.
 */
export async function spendPoints(user, amount) {
  const n = Math.round(Number(amount) || 0);
  if (n <= 0) throw new Error('spendPoints: amount must be positive');
  await ensurePointsProfile(user);
  const p = await RunnerProfile.findOneAndUpdate(
    { user, points: { $gte: n } },
    { $inc: { points: -n } },
    { new: true, lean: true, projection: { points: 1 } },
  );
  return p ? p.points : null;
}

/**
 * Credits a mini-game win in Play Points, charged against the daily budget.
 * `maxPerClaim` lets a game with its own server-side scoring (Bit Snake caps
 * a game at 150) use a different per-claim cap; the daily budget is shared.
 * Atomic: the update only applies if the budget fields are still what was
 * read (otherwise it re-reads and retries), so concurrent claims can't
 * overspend the day.
 * @returns {Promise<{ granted:number, balance:number, day:string, reason:string|null }>}
 *   `day` is the budget day (never earlier than one already recorded).
 */
export async function creditGamePoints({ user, points, today, maxPerClaim = MAX_POINTS_PER_CLAIM }) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const p = await ensurePointsProfile(user);
    const d = decidePoints(points, p, today, maxPerClaim);
    if (d.granted <= 0) return { granted: 0, balance: p.points || 0, day: d.day, reason: d.reason };
    const updated = await RunnerProfile.findOneAndUpdate(
      { _id: p._id, gamePointsDay: p.gamePointsDay ?? null, gamePointsToday: p.gamePointsToday ?? null },
      {
        $set: { gamePointsDay: d.day, gamePointsToday: d.used + d.granted },
        $inc: { points: d.granted, lifetimePoints: d.granted },
      },
      { new: true, lean: true, projection: { points: 1 } },
    );
    if (updated) return { granted: d.granted, balance: updated.points, day: d.day, reason: d.reason };
  }
  throw new Error(`Play Points budget busy for user ${user}`);
}
