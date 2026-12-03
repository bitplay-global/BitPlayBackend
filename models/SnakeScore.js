// Bit Snake leaderboard rows: one per plausible finished game.
import mongoose from 'mongoose';

const SnakeScoreSchema = new mongoose.Schema({
  user: { type: String, required: true },
  name: { type: String, default: 'Player' },
  mode: { type: String, required: true },
  maze: { type: String, default: '' },
  score: { type: Number, required: true },
  day: { type: String, required: true }, // UTC YYYY-MM-DD
  week: { type: String, required: true }, // ISO year-week (Monday start), e.g. 2026-W49
  at: { type: Date, default: Date.now },
});

SnakeScoreSchema.index({ mode: 1, maze: 1, day: 1, score: -1 });
SnakeScoreSchema.index({ mode: 1, maze: 1, week: 1, score: -1 });
SnakeScoreSchema.index({ mode: 1, maze: 1, score: -1 });
SnakeScoreSchema.index({ user: 1, mode: 1, maze: 1, score: -1 });

export default mongoose.models.SnakeScore || mongoose.model('SnakeScore', SnakeScoreSchema);
