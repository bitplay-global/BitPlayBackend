/**
 * Bit Match rules: level table, catalog, settings defaults, points and the
 * plausibility check for a finished level. Pure functions, no database.
 *
 * Bit Match is an original BitPlay match-3 puzzle. It pays Play Points only
 * (helpers/playPoints.js): never GH/s, BTC, hashpower or balance, never
 * convertible, transferable or purchasable.
 *
 * The level table mirrors the app's src/games/match/config.ts levelDef().
 */

export const MATCH_GAME_NAME = 'Bit Match';
export const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_LEVEL = 100;
export const EXTRA_MOVES = 5;
/** "Watch ad -> +5 moves": once per level. */
export const MAX_AD_CONTINUES = 1;
/** +5 moves bought with Play Points per level. */
export const MAX_BOUGHT_MOVES = 2;
export const SCORE_MOVE_LEFT = 60;
/**
 * Upper bound on points one move (or one hammer) can score: the whole board
 * (64 gems x 20) over a long cascade with specials chaining. Generous on
 * purpose: it only has to stop obviously forged scores.
 */
export const MAX_SCORE_PER_ACTION = 20000;
/** A swap plus its animations takes well over 250 ms. */
export const MIN_MS_PER_MOVE = 250;

export function levelDef(level) {
  const n = Math.max(1, Math.min(MAX_LEVEL, Math.floor(level)));
  const kinds = n <= 10 ? 5 : 6;
  const moves = 20 + (n % 5 === 0 ? 4 : 0) - Math.min(4, Math.floor(n / 20));
  // Tuned by simulation (median random-play score: ~5000 with 5 kinds / 20
  // moves, ~2900 with 6 kinds): levels 1-10 2500 -> 4480, then 2000 -> ~3600.
  const target = kinds === 5 ? 2500 + (n - 1) * 220 : 2000 + (n - 11) * 18;
  const collect = n >= 4 && n % 3 !== 0 ? { kind: n % kinds, count: Math.min(40, 12 + n) } : null;
  return { level: n, moves, target, kinds, collect };
}

export function starsFor(score, target) {
  if (score >= target * 2) return 3;
  if (score >= target * 1.5) return 2;
  return score >= target ? 1 : 0;
}

export const THEMES = [
  { id: 'match_theme_bitplay', name: 'BitPlay', price: 0 },
  { id: 'match_theme_ice', name: 'Ice', price: 1500 },
  { id: 'match_theme_gold', name: 'Gold', price: 4000 },
  { id: 'match_theme_neon', name: 'Neon', price: 6000 },
];
export const BOOSTERS = [
  { id: 'hammer', name: 'Hammer', price: 150, max: 20 },
  { id: 'shuffle', name: 'Shuffle', price: 100, max: 20 },
];
export const FREE_THEMES = THEMES.filter(t => t.price === 0).map(t => t.id);
export const DEFAULT_THEME = 'match_theme_bitplay';

export const DEFAULT_SETTINGS = { enabled: true, movesPrice: 100, maxPointsPerGame: 100 };

const intIn = (v, d, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : d);

export function normalizeMatchSettings(v = {}) {
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULT_SETTINGS.enabled,
    movesPrice: intIn(v.movesPrice, DEFAULT_SETTINGS.movesPrice, 1, 100000),
    maxPointsPerGame: intIn(v.maxPointsPerGame, DEFAULT_SETTINGS.maxPointsPerGame, 0, 1000),
  };
}

/** Shop item by id: a theme or a booster. */
export function findMatchItem(id) {
  if (typeof id !== 'string') return null;
  const theme = THEMES.find(t => t.id === id);
  if (theme) return { kind: 'theme', item: theme };
  const booster = BOOSTERS.find(b => b.id === id);
  if (booster) return { kind: 'booster', item: booster };
  return null;
}

const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0;

/**
 * Is a reported level plausible for this session? `session` carries level,
 * continues (ad), boughtMoves and boostersUsed as the server recorded them.
 * @returns {{ ok:true, game:object } | { ok:false, reason:string, game:object }}
 */
export function checkMatchGame(body, elapsedMs, session) {
  const { score, movesUsed, durationMs } = body || {};
  const won = body?.won;
  const collected = body?.collected ?? 0;
  const game = { score, movesUsed, durationMs, won, collected };
  const no = reason => ({ ok: false, reason, game: sanitize(game) });
  if (![score, movesUsed, durationMs].every(isNonNegInt)) return no('values must be non-negative integers');
  if (typeof won !== 'boolean') return no('won must be true or false');
  const def = levelDef(session.level);
  const allowed = def.moves + EXTRA_MOVES * ((session.continues || 0) + (session.boughtMoves || 0));
  if (movesUsed > allowed) return no('too many moves');
  if (durationMs > elapsedMs + 5000) return no('level longer than the session');
  if (durationMs < movesUsed * MIN_MS_PER_MOVE) return no('moves too fast');
  const actions = movesUsed + (session.boostersUsed || 0);
  const leftBonus = won ? (allowed - movesUsed) * SCORE_MOVE_LEFT : 0;
  if (score > actions * MAX_SCORE_PER_ACTION + leftBonus) return no('score too high');
  if (won && score < def.target) return no('won below the target');
  if (won && movesUsed === 0) return no('won without a move');
  if (!isNonNegInt(collected)) return no('collected must be a non-negative integer');
  // 64 gems is the most one action can clear.
  if (collected > actions * 64) return no('too many gems collected');
  if (won && def.collect && collected < def.collect.count) return no('won without the collect goal');
  return { ok: true, game };
}

function sanitize(g) {
  const out = {};
  for (const [k, v] of Object.entries(g)) out[k] = Number.isFinite(v) || typeof v === 'boolean' ? v : 0;
  return out;
}

/** Play Points asked for a plausible level (before the daily budget). Losses earn nothing. */
export function matchPoints({ won, stars, firstClear }, settings = DEFAULT_SETTINGS) {
  if (!won) return 0;
  const raw = 10 + 10 * Math.max(1, Math.min(3, stars)) + (firstClear ? 20 : 0);
  return Math.min(raw, settings.maxPointsPerGame);
}
