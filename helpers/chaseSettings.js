/**
 * Bit Chase settings (AppSettings key "chaseSettings", admin-overridable
 * later) and the /api/chase/config payload. Cached 60 s; an admin save
 * should call clearChaseCache().
 */
import AppSettings from '../models/AppSettings.js';
import { cached, clear } from './ttlCache.js';
import { normalizeChaseSettings, MAZES, SKINS, THEMES, UPGRADES, BASE_LIVES, MAX_BOUGHT_LIVES_PER_SESSION } from './chaseRules.js';

const KEY = 'chaseSettings';

export async function getChaseSettings() {
  return cached('chase:settings', 60_000, async () => {
    const row = await AppSettings.findOne({ key: KEY }).lean();
    return normalizeChaseSettings(row?.value || {});
  });
}

export async function setChaseSettings(input) {
  const value = normalizeChaseSettings(input);
  await AppSettings.findOneAndUpdate({ key: KEY }, { $set: { value } }, { upsert: true });
  clearChaseCache();
  return value;
}

export function clearChaseCache() {
  clear('chase:');
}

export async function buildChaseConfig() {
  const s = await getChaseSettings();
  return {
    enabled: s.enabled,
    pointsPerScore: s.pointsPerScore,
    bestBonus: s.bestBonus,
    maxPointsPerGame: s.maxPointsPerGame,
    baseLives: BASE_LIVES,
    lifePrice: s.lifePrice,
    maxBoughtLives: MAX_BOUGHT_LIVES_PER_SESSION,
    upgrades: UPGRADES.map(({ id, name, price, lives, requires }) => ({ id, name, price, lives, requires })),
    mazes: MAZES.map(({ id, name, unlockLevel, price }) => ({ id, name, unlockLevel, price })),
    skins: SKINS.map(({ id, name, price }) => ({ id, name, price })),
    themes: THEMES.map(({ id, name, price }) => ({ id, name, price })),
  };
}
