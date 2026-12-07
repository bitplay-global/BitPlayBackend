/**
 * Bit Snake settings (AppSettings key "snakeSettings", admin-overridable
 * later) and the /api/snake/config payload. Cached 60 s; an admin save
 * should call clearSnakeCache().
 */
import AppSettings from '../models/AppSettings.js';
import { cached, clear } from './ttlCache.js';
import { normalizeSnakeSettings, MODES, MAZES, SKINS, THEMES, UPGRADES, MAX_BOUGHT_CONTINUES_PER_SESSION, FOOD_PER_STAGE, STAGE_MS } from './snakeRules.js';

const KEY = 'snakeSettings';

export async function getSnakeSettings() {
  return cached('snake:settings', 60_000, async () => {
    const row = await AppSettings.findOne({ key: KEY }).lean();
    return normalizeSnakeSettings(row?.value || {});
  });
}

export async function setSnakeSettings(input) {
  const value = normalizeSnakeSettings(input);
  await AppSettings.findOneAndUpdate({ key: KEY }, { $set: { value } }, { upsert: true });
  clearSnakeCache();
  return value;
}

export function clearSnakeCache() {
  clear('snake:');
}

export async function buildSnakeConfig() {
  const s = await getSnakeSettings();
  return {
    enabled: s.enabled,
    pointsPerFood: s.pointsPerFood,
    bestBonus: s.bestBonus,
    maxPointsPerGame: s.maxPointsPerGame,
    continuePrice: s.continuePrice,
    stageBonus: s.stageBonus,
    foodPerStage: FOOD_PER_STAGE,
    stageMs: STAGE_MS,
    maxBoughtContinues: MAX_BOUGHT_CONTINUES_PER_SESSION,
    upgrades: UPGRADES.map(({ id, name, price }) => ({ id, name, price })),
    modes: [...MODES],
    mazes: MAZES.map(({ id, name, unlockScore, price }) => ({ id, name, unlockScore, price })),
    skins: SKINS.map(({ id, name, price }) => ({ id, name, price })),
    themes: THEMES.map(({ id, name, price }) => ({ id, name, price })),
  };
}
