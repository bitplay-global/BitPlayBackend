/**
 * Game Zone mini-game rewards, mounted at /api/games.
 *
 * Mini-games pay Play Points (helpers/playPoints.js), never GH/s, BTC or
 * balance. The app's `points` is only a request: the server caps it per claim
 * and per local day and credits RunnerProfile.points atomically.
 */
import express from 'express';
import UserMiningDetail from '../../models/UserMiningDetails.js';
import { requestDayString } from '../../helpers/clientTime.js';
import { creditGamePoints } from '../../helpers/playPoints.js';
import { recordGamePoints } from '../../helpers/gameEngagement.js';
import PlayPointsClaim from '../../models/PlayPointsClaim.js';
import RunnerProfile from '../../models/RunnerProfile.js';

const router = express.Router();
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const MAX_GAME_NAME = 40;
const CLAIM_ID = /^[A-Za-z0-9_-]{8,64}$/;

const bad = (res, message) => res.status(400).json({ success: false, message });

/** Validated claim body, or a string saying what is wrong. */
export function parseClaim(body) {
  const { user_id, game, points } = body || {};
  if (typeof user_id !== 'string' || !OBJECT_ID.test(user_id.trim())) return 'valid user_id is required';
  if (typeof game !== 'string' || !game.trim()) return 'game is required';
  if (game.trim().length > MAX_GAME_NAME) return `game must be at most ${MAX_GAME_NAME} characters`;
  if (typeof points !== 'number' || !Number.isFinite(points) || points < 0) return 'points must be a number >= 0';
  const { claim_id } = body;
  if (claim_id != null && (typeof claim_id !== 'string' || !CLAIM_ID.test(claim_id))) return 'claim_id must be 8-64 letters, digits, _ or -';
  return { user: user_id.trim().toLowerCase(), game: game.trim(), points, claimId: claim_id || null };
}

// POST /api/games/claim { user_id, game, points, offset, local_time? }
router.post('/claim', async (req, res) => {
  const claim = parseClaim(req.body);
  if (typeof claim === 'string') return bad(res, claim);
  const { user, game, points, claimId } = claim;
  try {
    // Idempotent retry: the same claim_id is credited once; a repeat gets the
    // first result back (and the current balance) instead of a second credit.
    if (claimId) {
      try {
        await PlayPointsClaim.create({ user, claim_id: claimId, game });
      } catch (err) {
        if (err?.code !== 11000) throw err;
        const [prev, prof] = await Promise.all([
          PlayPointsClaim.findOne({ user, claim_id: claimId }).lean(),
          RunnerProfile.findOne({ user }, { points: 1 }).lean(),
        ]);
        return res.json({
          success: true,
          granted: prev?.granted ?? 0,
          balance: prof?.points ?? 0,
          reason: prev?.granted == null ? 'claim already in progress' : null,
          streak_bonus: null,
          duplicate: true,
        });
      }
    }
    const mining = await UserMiningDetail.findOne({ user: req.body.user_id }, { offset: 1 }).lean();
    const today = requestDayString({ local_time: req.body.local_time, offset: req.body.offset, storedOffset: mining?.offset }, user);
    const c = await creditGamePoints({ user, points, today });
    if (claimId) await PlayPointsClaim.updateOne({ user, claim_id: claimId }, { $set: { granted: c.granted } }).catch(() => undefined);
    if (c.granted < Math.floor(points)) {
      console.warn(`[PlayPoints] user ${user} ${game}: asked ${points}, granted ${c.granted} (${c.reason})`);
    }
    // Logging and the streak bonus never throw (a failure there must not undo the credit).
    const streakBonus = c.granted > 0
      ? await recordGamePoints({ userId: user, points: c.granted, day: c.day, source: 'game', game })
      : null;
    return res.json({
      success: true,
      granted: c.granted,
      balance: c.balance + (streakBonus?.points || 0),
      reason: c.reason,
      streak_bonus: streakBonus,
    });
  } catch (err) {
    // Nothing was credited: free the claim_id so the app's retry can go through.
    if (claimId) await PlayPointsClaim.deleteOne({ user, claim_id: claimId, granted: null }).catch(() => undefined);
    console.error(`[PlayPoints] claim error for user ${user}:`, err.message);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

export default router;
