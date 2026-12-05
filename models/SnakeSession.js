// One Bit Snake game. Playable for 2 hours after start (SESSION_TTL_MS in
// helpers/snakeRules.js); rows are deleted two days after the start so a late
// /end retry still gets its first result back.
import mongoose from 'mongoose';

const SnakeSessionSchema = new mongoose.Schema({
  user: { type: String, required: true, index: true },
  mode: { type: String, required: true },
  maze: { type: String, default: '' }, // '' unless mode is maze
  seed: { type: Number, required: true },
  startedAt: { type: Date, default: Date.now },
  continues: { type: Number, default: 0 }, // "watch ad -> continue", max 1
  freeContinues: { type: Number, default: 0 }, // from the free-continue upgrade, max 1
  boughtContinues: { type: Number, default: 0 }, // paid with Play Points
  ended: { type: Boolean, default: false },
  endedAt: { type: Date, default: null },
  game: { type: mongoose.Schema.Types.Mixed, default: null }, // what the app reported
  flagged: { type: Boolean, default: false }, // implausible result
  flagReason: { type: String, default: null },
  result: { type: mongoose.Schema.Types.Mixed, default: null }, // first /end response
});

SnakeSessionSchema.index({ startedAt: 1 }, { expireAfterSeconds: 2 * 24 * 60 * 60 });

export default mongoose.models.SnakeSession || mongoose.model('SnakeSession', SnakeSessionSchema);
