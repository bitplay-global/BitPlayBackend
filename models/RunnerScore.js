// Bit Runner leaderboard rows: one per finished run.
import mongoose from 'mongoose';

const RunnerScoreSchema = new mongoose.Schema({
  user: { type: String, required: true },
  name: { type: String, default: 'Player' },
  score: { type: Number, required: true },
  stageReached: { type: Number, default: 1 },
  day: { type: String, required: true }, // UTC YYYY-MM-DD
  week: { type: String, required: true }, // ISO year-week, e.g. 2026-W48
  at: { type: Date, default: Date.now },
});

RunnerScoreSchema.index({ day: 1, score: -1 });
RunnerScoreSchema.index({ week: 1, score: -1 });
RunnerScoreSchema.index({ user: 1, day: 1 });
RunnerScoreSchema.index({ user: 1, week: 1 });

export default mongoose.models.RunnerScore || mongoose.model('RunnerScore', RunnerScoreSchema);
