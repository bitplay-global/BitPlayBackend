// Bit Chase player data: best score and level per maze, cosmetics and
// unlocked mazes. The Play Points balance is NOT here: it is
// RunnerProfile.points, the one wallet for every Game Zone game
// (helpers/playPoints.js).
import mongoose from 'mongoose';

const perMaze = () => ({
  grid: { type: Number, default: 0 },
  circuit: { type: Number, default: 0 },
  vault: { type: Number, default: 0 },
  orbit: { type: Number, default: 0 },
  core: { type: Number, default: 0 },
});

const ChaseProfileSchema = new mongoose.Schema({
  user: { type: String, required: true, unique: true },
  best: perMaze(),
  bestLevel: perMaze(),
  owned: { type: [String], default: [] }, // bought items; free ones are implied
  equipped: {
    skin: { type: String, default: 'chase_skin_bitplay' },
    theme: { type: String, default: 'chase_theme_bitplay' },
  },
  unlockedMazes: { type: [String], default: () => ['grid'] },
  gamesPlayed: { type: Number, default: 0 },
  name: { type: String, default: 'Player' },
}, { timestamps: true });

export default mongoose.models.ChaseProfile || mongoose.model('ChaseProfile', ChaseProfileSchema);
