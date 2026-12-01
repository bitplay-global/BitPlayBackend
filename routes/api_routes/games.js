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

const router = express.Router();
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const MAX_GAME_NAME = 40;

const bad = (res, message) => res.status(400).json({ success: false, message });

/** Validated claim body, or a string saying what is wrong. */
export function parseClaim(body) {
  const { user_id, game, points } = body || {};
  if (typeof user_id !== 'string' || !OBJECT_ID.test(user_id.trim())) return 'valid user_id is required';
  if (typeof game !== 'string' || !game.trim()) return 'game is required';
  if (game.trim().length > MAX_GAME_NAME) return `game must be at most ${MAX_GAME_NAME} characters`;
  if (typeof points !== 'number' || !Number.isFinite(points) || points < 0) return 'points must be a number >= 0';
  return { user: user_id.trim().toLowerCase(), game: game.trim(), points };
}

// POST /api/games/claim { user_id, game, points, offset, local_time? }
router.post('/claim', async (req, res) => {
  const claim = parseClaim(req.body);
  if (typeof claim === 'string') return bad(res, claim);
  const { user, game, points } = claim;
  try {
    const mining = await UserMiningDetail.findOne({ user: req.body.user_id }, { offset: 1 }).lean();
    const today = requestDayString({ local_time: req.body.local_time, offset: req.body.offset, storedOffset: mining?.offset }, user);
    const c = await creditGamePoints({ user, points, today });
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
    console.error(`[PlayPoints] claim error for user ${user}:`, err.message);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

export default router;
