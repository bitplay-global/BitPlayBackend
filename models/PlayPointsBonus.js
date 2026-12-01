// models/PlayPointsBonus.js
//
// One row per game-streak bonus paid in Play Points (helpers/gameEngagement.js
// recordGamePoints). The unique key `gamestreakpts:<user>:<day>` makes the
// bonus pay once per user and local day, also under concurrent claims.
import mongoose from 'mongoose';

const PlayPointsBonusSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  user: { type: String, required: true },
  day: { type: String, required: true }, // YYYY-MM-DD, user's local day
  points: { type: Number, required: true, min: 0 },
  streakDays: { type: Number, default: 0 },
  at: { type: Date, default: () => new Date() },
});

PlayPointsBonusSchema.index({ at: -1 });

export default mongoose.models.PlayPointsBonus || mongoose.model('PlayPointsBonus', PlayPointsBonusSchema);
