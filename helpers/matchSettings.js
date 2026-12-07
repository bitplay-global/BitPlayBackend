/**
 * Bit Match settings (AppSettings key "matchSettings", admin-overridable
 * later) and the /api/match/config payload. Cached 60 s; an admin save
 * should call clearMatchCache().
 */
import AppSettings from '../models/AppSettings.js';
import { cached, clear } from './ttlCache.js';
import { normalizeMatchSettings, THEMES, BOOSTERS, MAX_BOUGHT_MOVES, EXTRA_MOVES, MAX_LEVEL } from './matchRules.js';

const KEY = 'matchSettings';

export async function getMatchSettings() {
  return cached('match:settings', 60_000, async () => {
    const row = await AppSettings.findOne({ key: KEY }).lean();
    return normalizeMatchSettings(row?.value || {});
  });
}

export async function setMatchSettings(input) {
  const value = normalizeMatchSettings(input);
  await AppSettings.findOneAndUpdate({ key: KEY }, { $set: { value } }, { upsert: true });
  clearMatchCache();
  return value;
}

export function clearMatchCache() {
  clear('match:');
}

export async function buildMatchConfig() {
  const s = await getMatchSettings();
  return {
    enabled: s.enabled,
    movesPrice: s.movesPrice,
    maxBoughtMoves: MAX_BOUGHT_MOVES,
    extraMoves: EXTRA_MOVES,
    maxLevel: MAX_LEVEL,
    maxPointsPerGame: s.maxPointsPerGame,
    themes: THEMES.map(({ id, name, price }) => ({ id, name, price })),
    boosters: BOOSTERS.map(({ id, name, price, max }) => ({ id, name, price, max })),
  };
}
