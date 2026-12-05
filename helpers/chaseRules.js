/**
 * Bit Chase rules: catalog, settings defaults, points and the plausibility
 * check for a finished game. Pure functions, no database.
 *
 * Bit Chase is an original maze-chase game: the player collects bits while
 * four Glitch bots chase; power cores make the bots catchable for a while.
 * It pays Play Points only (helpers/playPoints.js): never GH/s, BTC,
 * hashpower or balance, never convertible, transferable or purchasable.
 */

export const CHASE_GAME_NAME = 'Bit Chase';
export const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
/** "Watch ad -> extra life": at most once per game. */
export const MAX_CONTINUES_PER_SESSION = 1;
/** Extra lives bought with Play Points during one game. */
export const MAX_BOUGHT_LIVES_PER_SESSION = 2;
export const BASE_LIVES = 3;

// Permanent life upgrades: each adds one starting life to every game. Bought
// in order (`requires`); stored in ChaseProfile.owned like cosmetics.
export const UPGRADES = [
  { id: 'chase_life_1', name: '+1 starting life', price: 3000, lives: 1, requires: null },
  { id: 'chase_life_2', name: '+1 starting life', price: 8000, lives: 1, requires: 'chase_life_1' },
];

/** Starting lives for a player who owns `owned` (base + life upgrades). */
export function startLivesFor(owned = []) {
  return BASE_LIVES + UPGRADES.filter(u => owned.includes(u.id)).reduce((n, u) => n + u.lives, 0);
}

// Each maze unlocks by reaching level >= unlockLevel in the previous maze, or
// by buying it. `grid` is always open.
export const MAZES = [
  { id: 'grid', name: 'Grid', unlockLevel: 3, price: 0 },
  { id: 'circuit', name: 'Circuit', unlockLevel: 3, price: 1000 },
  { id: 'vault', name: 'Vault', unlockLevel: 3, price: 2000 },
  { id: 'orbit', name: 'Orbit', unlockLevel: 3, price: 3000 },
  { id: 'core', name: 'Core', unlockLevel: 3, price: 5000 },
];
export const MAZE_IDS = MAZES.map(m => m.id);
export const FREE_MAZES = ['grid'];
export const DEFAULT_MAZE = 'grid';

export const SKINS = [
  { id: 'chase_skin_bitplay', name: 'BitPlay', price: 0 },
  { id: 'chase_skin_gold', name: 'Gold', price: 2000 },
  { id: 'chase_skin_neon', name: 'Neon', price: 4000 },
  { id: 'chase_skin_prism', name: 'Prism', price: 9000 },
];
export const THEMES = [
  { id: 'chase_theme_bitplay', name: 'BitPlay', price: 0 },
  { id: 'chase_theme_retro', name: 'Retro', price: 0 },
  { id: 'chase_theme_matrix', name: 'Matrix', price: 2500 },
  { id: 'chase_theme_sunset', name: 'Sunset', price: 2500 },
];
export const FREE_ITEMS = [...SKINS, ...THEMES].filter(i => i.price === 0).map(i => i.id);
export const DEFAULT_EQUIPPED = { skin: 'chase_skin_bitplay', theme: 'chase_theme_bitplay' };

// Scoring the app uses (the server only checks the upper bound).
export const SCORE = { bit: 10, power: 50, botMax: 1600, levelClear: 500 };
// Player moves at most ~9 cells/s, so at least 110 ms per bit.
export const MS_PER_BIT = 110;
// Every maze has fewer than 400 bits and exactly 4 power cores.
export const MAX_BITS_PER_LEVEL = 400;
export const POWERS_PER_LEVEL = 4;
export const BOTS = 4;
// A level can't be cleared in under 20 s.
export const MS_PER_LEVEL = 20000;

export const DEFAULT_SETTINGS = { enabled: true, pointsPerScore: 100, bestBonus: 20, maxPointsPerGame: 150, lifePrice: 100 };

const nonNegInt = (v, d, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : d);

/** Settings from AppSettings "chaseSettings" merged over the defaults. */
export function normalizeChaseSettings(v = {}) {
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULT_SETTINGS.enabled,
    pointsPerScore: nonNegInt(v.pointsPerScore, DEFAULT_SETTINGS.pointsPerScore, 1, 100000),
    bestBonus: nonNegInt(v.bestBonus, DEFAULT_SETTINGS.bestBonus, 0, 1000),
    maxPointsPerGame: nonNegInt(v.maxPointsPerGame, DEFAULT_SETTINGS.maxPointsPerGame, 0, 1000),
    lifePrice: nonNegInt(v.lifePrice, DEFAULT_SETTINGS.lifePrice, 1, 100000),
  };
}

/** Shop item by id: a skin, a theme, a life upgrade, or `maze_<id>` (not the free grid). */
export function findChaseItem(id) {
  if (typeof id !== 'string') return null;
  const upgrade = UPGRADES.find(i => i.id === id);
  if (upgrade) return { kind: 'upgrade', item: upgrade };
  const skin = SKINS.find(i => i.id === id);
  if (skin) return { kind: 'skin', item: skin };
  const theme = THEMES.find(i => i.id === id);
  if (theme) return { kind: 'theme', item: theme };
  const m = /^maze_([a-z]+)$/.exec(id);
  const maze = m && MAZES.find(x => x.id === m[1] && x.price > 0);
  if (maze) return { kind: 'maze', item: maze };
  return null;
}

/** The maze unlocked by reaching its unlockLevel in `mazeId` (the next one), or null. */
export function nextMaze(mazeId) {
  const i = MAZE_IDS.indexOf(mazeId);
  return i >= 0 && i < MAZES.length - 1 ? MAZES[i + 1] : null;
}

const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0;

/** Highest score a game with these counts can reach. */
export function maxScore({ bits, powers, bots, levelsCleared }) {
  return bits * SCORE.bit + powers * SCORE.power + bots * SCORE.botMax
    + SCORE.levelClear * (levelsCleared * (levelsCleared + 1)) / 2;
}

/**
 * Is a reported game plausible for a session that has been running
 * `elapsedMs` on the server clock? `extraLifeGranted` is whether the server
 * recorded an ad /continue for the session; `lives` is what the session
 * started with (base + upgrades) and `boughtLives` how many extra lives were
 * paid for with Play Points during it.
 * @returns {{ ok:true, game:object } | { ok:false, reason:string, game:object }}
 */
export function checkChaseGame(body, elapsedMs, extraLifeGranted = false, { lives = BASE_LIVES, boughtLives = 0 } = {}) {
  const { score, bits, powers, bots, levelsCleared, level, durationMs, livesUsed } = body || {};
  const extraLife = body?.extraLife ?? false;
  const game = { score, bits, powers, bots, levelsCleared, level, durationMs, livesUsed, extraLife };
  const no = reason => ({ ok: false, reason, game: sanitize(game) });
  if (![score, bits, powers, bots, levelsCleared, level, durationMs, livesUsed].every(isNonNegInt)) return no('values must be non-negative integers');
  if (typeof extraLife !== 'boolean') return no('extraLife must be true or false');
  if (extraLife && !extraLifeGranted) return no('extra life was not granted');
  if (durationMs > elapsedMs + 5000) return no('game longer than the session');
  if (level < 1 || (level !== levelsCleared && level !== levelsCleared + 1)) return no('level does not match levels cleared');
  if (levelsCleared > durationMs / MS_PER_LEVEL) return no('levels cleared too fast');
  if (bits > durationMs / MS_PER_BIT) return no('bits collected too fast');
  if (bits > (levelsCleared + 1) * MAX_BITS_PER_LEVEL) return no('too many bits');
  if (powers > POWERS_PER_LEVEL * (levelsCleared + 1)) return no('too many power cores');
  if (bots > BOTS * powers) return no('too many bots caught');
  if (livesUsed > lives + boughtLives + (extraLife ? 1 : 0)) return no('too many lives used');
  if (score > maxScore({ bits, powers, bots, levelsCleared })) return no('score too high');
  return { ok: true, game };
}

function sanitize(g) {
  const out = {};
  for (const [k, v] of Object.entries(g)) out[k] = Number.isFinite(v) || typeof v === 'boolean' ? v : 0;
  return out;
}

/** Play Points asked for a plausible game (before the daily budget). */
export function chasePoints({ score, isBest }, settings = DEFAULT_SETTINGS) {
  const raw = Math.floor(score / settings.pointsPerScore) + (isBest ? settings.bestBonus : 0);
  return Math.min(raw, settings.maxPointsPerGame);
}
