// One Bit Match level attempt. Playable for 2 hours after start
// (SESSION_TTL_MS in helpers/matchRules.js); rows are deleted two days after
// the start so a late /end retry still gets its first result back.
import mongoose from 'mongoose';

const MatchSessionSchema = new mongoose.Schema({
  user: { type: String, required: true, index: true },
  level: { type: Number, required: true },
  seed: { type: Number, required: true },
  startedAt: { type: Date, default: Date.now },
  continues: { type: Number, default: 0 }, // "watch ad -> +5 moves", max 1
  boughtMoves: { type: Number, default: 0 }, // +5 moves paid with Play Points
  boostersUsed: { type: Number, default: 0 },
  ended: { type: Boolean, default: false },
  endedAt: { type: Date, default: null },
  game: { type: mongoose.Schema.Types.Mixed, default: null }, // what the app reported
  flagged: { type: Boolean, default: false },
  flagReason: { type: String, default: null },
  result: { type: mongoose.Schema.Types.Mixed, default: null }, // first /end response
});

MatchSessionSchema.index({ startedAt: 1 }, { expireAfterSeconds: 2 * 24 * 60 * 60 });

export default mongoose.models.MatchSession || mongoose.model('MatchSession', MatchSessionSchema);
