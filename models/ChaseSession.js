// One Bit Chase game. Playable for 2 hours after start (SESSION_TTL_MS in
// helpers/chaseRules.js); rows are deleted two days after the start so a late
// /end retry still gets its first result back.
import mongoose from 'mongoose';

const ChaseSessionSchema = new mongoose.Schema({
  user: { type: String, required: true, index: true },
  maze: { type: String, required: true },
  seed: { type: Number, required: true },
  startedAt: { type: Date, default: Date.now },
  continues: { type: Number, default: 0 }, // "watch ad -> extra life", max 1
  lives: { type: Number, default: 3 }, // starting lives (base + upgrades owned at /start)
  boughtLives: { type: Number, default: 0 }, // extra lives paid with Play Points
  ended: { type: Boolean, default: false },
  endedAt: { type: Date, default: null },
  game: { type: mongoose.Schema.Types.Mixed, default: null }, // what the app reported
  flagged: { type: Boolean, default: false }, // implausible result
  flagReason: { type: String, default: null },
  result: { type: mongoose.Schema.Types.Mixed, default: null }, // first /end response
});

ChaseSessionSchema.index({ startedAt: 1 }, { expireAfterSeconds: 2 * 24 * 60 * 60 });

export default mongoose.models.ChaseSession || mongoose.model('ChaseSession', ChaseSessionSchema);
