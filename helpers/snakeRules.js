/**
 * Bit Snake rules: catalog, settings defaults, points and the plausibility
 * check for a finished game. Pure functions, no database.
 *
 * Bit Snake pays Play Points only (helpers/playPoints.js): never GH/s, BTC,
 * hashpower or balance, never convertible, transferable or purchasable.
 */

export const SNAKE_GAME_NAME = 'Bit Snake';
export const MODES = ['classic', 'maze', 'wrap'];
export const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
/** "Watch ad -> continue": at most once per game. */
export const MAX_CONTINUES_PER_SESSION = 1;
/** Continues bought with Play Points during one game. */
export const MAX_BOUGHT_CONTINUES_PER_SESSION = 2;

// Permanent upgrades, stored in SnakeProfile.owned like cosmetics.
export const UPGRADES = [
  { id: 'snake_free_continue', name: 'Free continue every game', price: 5000 },
];
export const FREE_CONTINUE_UPGRADE = 'snake_free_continue';

// Each maze unlocks by scoring >= its unlockScore in the previous maze, or by
// buying it. `box` is always open.
export const MAZES = [
  { id: 'box', name: 'Box', unlockScore: 0, price: 0 },
  { id: 'tunnels', name: 'Tunnels', unlockScore: 30, price: 800 },
  { id: 'cross', name: 'Cross', unlockScore: 40, price: 1500 },
  { id: 'spiral', name: 'Spiral', unlockScore: 50, price: 2500 },
  { id: 'rooms', name: 'Rooms', unlockScore: 60, price: 4000 },
];
export const MAZE_IDS = MAZES.map(m => m.id);
export const FREE_MAZES = ['box'];

export const SKINS = [
  { id: 'snake_skin_classic', name: 'Classic', price: 0 },
  { id: 'snake_skin_neon', name: 'Neon', price: 1500 },
  { id: 'snake_skin_gold', name: 'Gold', price: 4000 },
  { id: 'snake_skin_rainbow', name: 'Rainbow', price: 9000 },
];
export const THEMES = [
  { id: 'snake_theme_bitplay', name: 'BitPlay', price: 0 },
  { id: 'snake_theme_lcd', name: 'LCD', price: 0 },
  { id: 'snake_theme_midnight', name: 'Midnight', price: 1000 },
  { id: 'snake_theme_sunset', name: 'Sunset', price: 2500 },
];
export const FREE_ITEMS = [...SKINS, ...THEMES].filter(i => i.price === 0).map(i => i.id);
export const DEFAULT_EQUIPPED = { skin: 'snake_skin_classic', theme: 'snake_theme_bitplay' };

/**
 * Stages: a stage ends after FOOD_PER_STAGE bits or STAGE_MS of play, whichever
 * comes first; each stage cleared pays `stageBonus` and speeds the snake up.
 */
export const FOOD_PER_STAGE = 6;
export const STAGE_MS = 90_000;

export const DEFAULT_SETTINGS = { enabled: true, pointsPerFood: 2, bestBonus: 20, maxPointsPerGame: 150, continuePrice: 100, stageBonus: 5 };

const nonNegInt = (v, d, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : d);

/** Settings from AppSettings "snakeSettings" merged over the defaults. */
export function normalizeSnakeSettings(v = {}) {
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULT_SETTINGS.enabled,
    pointsPerFood: nonNegInt(v.pointsPerFood, DEFAULT_SETTINGS.pointsPerFood, 100),
    bestBonus: nonNegInt(v.bestBonus, DEFAULT_SETTINGS.bestBonus, 1000),
    maxPointsPerGame: nonNegInt(v.maxPointsPerGame, DEFAULT_SETTINGS.maxPointsPerGame, 1000),
    continuePrice: Number.isInteger(v.continuePrice) && v.continuePrice >= 1 && v.continuePrice <= 100000 ? v.continuePrice : DEFAULT_SETTINGS.continuePrice,
    stageBonus: nonNegInt(v.stageBonus, DEFAULT_SETTINGS.stageBonus, 100),
  };
}

/** Shop item by id: a skin, a theme, an upgrade, or `maze_<id>` (not the free box). */
export function findSnakeItem(id) {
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

/** The maze unlocked by scoring in `mazeId` (the next one), or null. */
export function nextMaze(mazeId) {
  const i = MAZE_IDS.indexOf(mazeId);
  return i >= 0 && i < MAZES.length - 1 ? MAZES[i + 1] : null;
}

/** Profile field path for a best score: best.classic, best.wrap, best.maze.<id>. */
export const bestKey = (mode, maze) => (mode === 'maze' ? `best.maze.${maze}` : `best.${mode}`);

const isNonNegInt = v => Number.isInteger(v) && v >= 0;

/**
 * Is a reported game plausible for a session that has been running
 * `elapsedMs` on the server clock? Fastest tick is 70 ms per cell and food
 * needs >= 2 cells of travel, so one food per 140 ms at best.
 * @returns {{ ok:true, game:object } | { ok:false, reason:string, game:object }}
 */
export function checkSnakeGame(body, elapsedMs) {
  const { score, food, bonus, length, durationMs, speedLevel } = body || {};
  // Apps before 2.0.7 send no `stages`: they clear none (and their speed
  // follows food only, which the speed check below still covers).
  const stages = body?.stages === undefined ? 0 : body.stages;
  const game = { score, food, bonus, length, durationMs, speedLevel, stages };
  const no = reason => ({ ok: false, reason, game: sanitize(game) });
  if (![score, food, bonus, length, durationMs, speedLevel, stages].every(isNonNegInt)) return no('values must be non-negative integers');
  if (durationMs > elapsedMs + 5000) return no('game longer than the session');
  if (food + bonus > durationMs / 140) return no('food eaten too fast');
  if (bonus > food / 3 + 1) return no('too many bonus bugs');
  if (length > 3 + food + bonus * 2 + 2) return no('snake too long');
  // Each stage ends by bits or by time, so it is bounded by both together.
  if (stages > Math.floor(food / FOOD_PER_STAGE) + Math.floor(durationMs / STAGE_MS)) return no('too many stages');
  if (speedLevel > 10 || speedLevel > 1 + Math.max(stages, Math.floor(food / 5))) return no('speed level too high');
  if (score > (food + bonus * 5) * Math.max(speedLevel, 1)) return no('score too high');
  return { ok: true, game };
}

function sanitize(g) {
  const out = {};
  for (const [k, v] of Object.entries(g)) out[k] = Number.isFinite(v) ? v : 0;
  return out;
}

/** Play Points asked for a plausible game (before the daily budget). */
export function snakePoints({ food, bonus, isBest, stages = 0 }, settings = DEFAULT_SETTINGS) {
  const raw = settings.pointsPerFood * (food + bonus * 5) + (isBest ? settings.bestBonus : 0) + stages * (settings.stageBonus ?? 0);
  return Math.min(raw, settings.maxPointsPerGame);
}
