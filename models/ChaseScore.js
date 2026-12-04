// Bit Chase leaderboard rows: one per plausible finished game.
import mongoose from 'mongoose';

const ChaseScoreSchema = new mongoose.Schema({
  user: { type: String, required: true },
  name: { type: String, default: 'Player' },
  maze: { type: String, required: true },
  score: { type: Number, required: true },
  level: { type: Number, default: 1 },
  day: { type: String, required: true }, // UTC YYYY-MM-DD
  week: { type: String, required: true }, // ISO year-week (Monday start), e.g. 2026-W49
  at: { type: Date, default: Date.now },
});

ChaseScoreSchema.index({ maze: 1, day: 1, score: -1 });
ChaseScoreSchema.index({ maze: 1, week: 1, score: -1 });
ChaseScoreSchema.index({ maze: 1, score: -1 });
ChaseScoreSchema.index({ user: 1, maze: 1, score: -1 });

export default mongoose.models.ChaseScore || mongoose.model('ChaseScore', ChaseScoreSchema);
