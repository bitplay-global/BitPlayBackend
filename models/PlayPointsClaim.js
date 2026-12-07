// models/PlayPointsClaim.js
//
// One row per /api/games/claim request that carried a client `claim_id`. The
// app retries a claim whose response was lost (the player already watched the
// video); the unique (user, claim_id) key makes that retry return the first
// result instead of crediting the win twice. Rows expire after 7 days.
import mongoose from 'mongoose';

const PlayPointsClaimSchema = new mongoose.Schema({
  user: { type: String, required: true },
  claim_id: { type: String, required: true },
  game: { type: String, default: '' },
  granted: { type: Number, default: null }, // null while the first request is still crediting
  at: { type: Date, default: () => new Date() },
});

PlayPointsClaimSchema.index({ user: 1, claim_id: 1 }, { unique: true });
PlayPointsClaimSchema.index({ at: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

export default mongoose.models.PlayPointsClaim || mongoose.model('PlayPointsClaim', PlayPointsClaimSchema);
