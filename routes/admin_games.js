/**
 * Admin: Bit Snake, Bit Chase and Bit Match (/admin/games). On/off switches,
 * Play Points per game and the prices players pay in Play Points for lives,
 * continues and extra moves. Mounted by routes/admin.js behind its
 * requireAuth. Each save goes through the game's own normalizer, so a value
 * out of range falls back to the default instead of being stored.
 */
import express from 'express';
import SnakeSession from '../models/SnakeSession.js';
import ChaseSession from '../models/ChaseSession.js';
import MatchSession from '../models/MatchSession.js';
import MatchProfile from '../models/MatchProfile.js';
import { getSnakeSettings, setSnakeSettings } from '../helpers/snakeSettings.js';
import { getChaseSettings, setChaseSettings } from '../helpers/chaseSettings.js';
import { getMatchSettings, setMatchSettings, clearMatchCache } from '../helpers/matchSettings.js';

const GAMES = ['snake', 'chase', 'match'];
const checked = v => v === 'on' || v === 'true' || v === true;
/** Form fields arrive as strings; the normalizers want integers. */
const int = v => (v === '' || v == null ? undefined : Number(v));

function startOfUtcDay(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

async function todayStats() {
  const since = startOfUtcDay();
  const count = async (Model, extra = {}) => Model.countDocuments({ startedAt: { $gte: since }, ...extra });
  const row = async Model => ({
    started: await count(Model),
    finished: await count(Model, { ended: true }),
    flagged: await count(Model, { flagged: true }),
  });
  const [snake, chase, match] = await Promise.all([row(SnakeSession), row(ChaseSession), row(MatchSession)]);
  return { snake, chase, match };
}

export default function gamesAdminRouter(requireAuth) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/', async (req, res) => {
    const flash = { message: req.session.gamesMessage || null, error: req.session.gamesError || null };
    req.session.gamesMessage = null;
    req.session.gamesError = null;
    try {
      const [snake, chase, match, stats, top] = await Promise.all([
        getSnakeSettings(), getChaseSettings(), getMatchSettings(), todayStats(),
        MatchProfile.find({ totalStars: { $gt: 0 } }, { name: 1, totalStars: 1, unlocked: 1 })
          .sort({ totalStars: -1, unlocked: -1, starsAt: 1 }).limit(10).lean(),
      ]);
      res.render('games', { title: 'Mini-games', user: req.session.adminUser, settings: { snake, chase, match }, stats, top, flash });
    } catch (err) {
      console.error('[Admin Games] load error:', err);
      res.status(500).send('Failed to load mini-games admin.');
    }
  });

  router.post('/:game/settings', async (req, res) => {
    const { game } = req.params;
    if (!GAMES.includes(game)) return res.status(404).send('Unknown game.');
    const b = req.body || {};
    try {
      if (game === 'snake') {
        await setSnakeSettings({
          enabled: checked(b.enabled), pointsPerFood: int(b.pointsPerFood), bestBonus: int(b.bestBonus),
          maxPointsPerGame: int(b.maxPointsPerGame), continuePrice: int(b.continuePrice), stageBonus: int(b.stageBonus),
        });
      } else if (game === 'chase') {
        await setChaseSettings({
          enabled: checked(b.enabled), pointsPerScore: int(b.pointsPerScore), bestBonus: int(b.bestBonus),
          maxPointsPerGame: int(b.maxPointsPerGame), lifePrice: int(b.lifePrice),
        });
      } else {
        await setMatchSettings({
          enabled: checked(b.enabled), movesPrice: int(b.movesPrice), maxPointsPerGame: int(b.maxPointsPerGame),
        });
        clearMatchCache();
      }
      req.session.gamesMessage = `${game === 'snake' ? 'Bit Snake' : game === 'chase' ? 'Bit Chase' : 'Bit Match'} settings saved.`;
    } catch (err) {
      console.error('[Admin Games] settings save error:', err);
      req.session.gamesError = 'Failed to save settings.';
    }
    res.redirect('/admin/games');
  });

  return router;
}
