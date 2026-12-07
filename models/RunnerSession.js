// One Bit Runner run. Stage claims are timed on the server clock and credited
// once each; rows expire two days after the run starts.
import mongoose from 'mongoose';

const StageClaimSchema = new mongoose.Schema({
  stage: { type: Number, required: true },
  at: { type: Date, required: true },
  coins: { type: Number, default: 0 },
  boxes: { type: Number, default: 0 },
  points: { type: Number, default: 0 },
  breakdown: { type: mongoose.Schema.Types.Mixed, default: undefined },
  doubled: { type: Boolean, default: false },
}, { _id: false });

const RunnerSessionSchema = new mongoose.Schema({
  user: { type: String, required: true, index: true },
  startedAt: { type: Date, default: Date.now },
  platform: { type: String, default: '' },
  used: { type: [String], default: [] }, // powerups consumed at start
  streakCount: { type: Number, default: 0 },
  streakBonus: { type: Number, default: 0 }, // fixed at start for the whole run
  stageClaims: { type: [StageClaimSchema], default: [] },
  revivesUsed: { type: Number, default: 0 },
  adRevivesUsed: { type: Number, default: 0 },
  ended: { type: Boolean, default: false },
  endedAt: { type: Date, default: null },
  score: { type: Number, default: 0 },
  stageReached: { type: Number, default: 0 },
  coinsTotal: { type: Number, default: 0 },
  isBest: { type: Boolean, default: false },
});

RunnerSessionSchema.index({ startedAt: 1 }, { expireAfterSeconds: 2 * 24 * 60 * 60 });

export default mongoose.models.RunnerSession || mongoose.model('RunnerSession', RunnerSessionSchema);
