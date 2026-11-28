// Bit Runner player profile. Runner Points only: never balance, BTC, GH/s or
// hashpower, never convertible, transferable or purchasable with money.
import mongoose from 'mongoose';

const RunnerProfileSchema = new mongoose.Schema({
  user: { type: String, required: true, unique: true },
  points: { type: Number, default: 0, min: 0 },
  lifetimePoints: { type: Number, default: 0, min: 0 },
  owned: { type: [String], default: () => ['char_bit', 'trail_none'] },
  equipped: {
    character: { type: String, default: 'char_bit' },
    trail: { type: String, default: 'trail_none' },
  },
  powerups: {
    magnet: { type: Number, default: 0, min: 0 },
    shield: { type: Number, default: 0, min: 0 },
    headstart: { type: Number, default: 0, min: 0 },
    revive: { type: Number, default: 0, min: 0 },
  },
  bestScore: { type: Number, default: 0 },
  bestStage: { type: Number, default: 0 },
  totalRuns: { type: Number, default: 0 },
  streak: {
    count: { type: Number, default: 0 },
    lastDay: { type: String, default: null }, // user's local YYYY-MM-DD
  },
  // Leaderboard display name, refreshed at the end of each run.
  name: { type: String, default: 'Player' },
}, { timestamps: true });

// All-time leaderboard reads the best score per player from here.
RunnerProfileSchema.index({ bestScore: -1 });

export default mongoose.models.RunnerProfile || mongoose.model('RunnerProfile', RunnerProfileSchema);
