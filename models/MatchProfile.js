// Bit Match player data: level progress, stars, gem themes and boosters.
// The Play Points balance is NOT here: it is RunnerProfile.points, the one
// wallet for every Game Zone game (helpers/playPoints.js).
import mongoose from 'mongoose';

const MatchProfileSchema = new mongoose.Schema({
  user: { type: String, required: true, unique: true },
  unlocked: { type: Number, default: 0 }, // highest level cleared
  stars: { type: Map, of: Number, default: {} }, // "level" -> best stars
  owned: { type: [String], default: [] }, // bought themes; free ones are implied
  equipped: { theme: { type: String, default: 'match_theme_bitplay' } },
  boosters: {
    hammer: { type: Number, default: 0 },
    shuffle: { type: Number, default: 0 },
  },
  gamesPlayed: { type: Number, default: 0 },
  name: { type: String, default: 'Player' },
}, { timestamps: true });

export default mongoose.models.MatchProfile || mongoose.model('MatchProfile', MatchProfileSchema);
