// Bit Snake player data: best scores, cosmetics and unlocked mazes. The Play
// Points balance is NOT here: it is RunnerProfile.points, the one wallet for
// every Game Zone game (helpers/playPoints.js).
import mongoose from 'mongoose';

const SnakeProfileSchema = new mongoose.Schema({
  user: { type: String, required: true, unique: true },
  best: {
    classic: { type: Number, default: 0 },
    wrap: { type: Number, default: 0 },
    maze: {
      box: { type: Number, default: 0 },
      tunnels: { type: Number, default: 0 },
      cross: { type: Number, default: 0 },
      spiral: { type: Number, default: 0 },
      rooms: { type: Number, default: 0 },
    },
  },
  owned: { type: [String], default: [] }, // bought items; free ones are implied
  equipped: {
    skin: { type: String, default: 'snake_skin_classic' },
    theme: { type: String, default: 'snake_theme_bitplay' },
  },
  unlockedMazes: { type: [String], default: () => ['box'] },
  gamesPlayed: { type: Number, default: 0 },
  name: { type: String, default: 'Player' },
}, { timestamps: true });

export default mongoose.models.SnakeProfile || mongoose.model('SnakeProfile', SnakeProfileSchema);
