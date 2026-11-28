/**
 * Bit Runner: server-authoritative rules, as pure functions (no database).
 *
 * Policy (do not change without product sign-off):
 *   - Rewards are Runner Points only. Points are never GH/s, BTC, hashpower or
 *     balance, and are never convertible, transferable or purchasable with
 *     money. Nothing here touches any balance, mining or hashpower model.
 *   - The app mirrors these constants, but the server decides: claims are
 *     clamped to the caps, timed against the server clock, and credited once.
 */

export const STAGE_COUNT = 6;
export const STAGE_DURATIONS = [60, 60, 60, 60, 60, 75]; // seconds
export const HEADSTART_SECONDS = 20; // headstart may shorten stage 1 by this much
export const MAX_REVIVES_PER_SESSION = 2;
export const MAX_AD_REVIVES_PER_SESSION = 1;
export const SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000; // a run older than this can't claim
export const SCORE_PER_SECOND = 40;
export const SCORE_PER_COIN = 5;
export const SCORE_MARGIN = 2000;
export const MAX_EVENTS_PER_CALL = 50;
export const MAX_EVENT_COUNT = 20; // one event's `count` is clamped to this

export const SHOP = Object.freeze({
  characters: [
    { id: 'char_bit', name: 'Bit', price: 0 },
    { id: 'char_nova', name: 'Nova', price: 2000 },
    { id: 'char_volt', name: 'Volt', price: 5000 },
    { id: 'char_aurum', name: 'Aurum', price: 12000 },
  ],
  trails: [
    { id: 'trail_none', name: 'None', price: 0 },
    { id: 'trail_spark', name: 'Spark', price: 1000 },
    { id: 'trail_flame', name: 'Flame', price: 3000 },
    { id: 'trail_prism', name: 'Prism', price: 7000 },
  ],
  powerups: [
    { id: 'magnet', name: 'Magnet', price: 150, max: 20 },
    { id: 'shield', name: 'Shield', price: 250, max: 20 },
    { id: 'headstart', name: 'Headstart', price: 300, max: 20 },
    { id: 'revive', name: 'Revive', price: 400, max: 20 },
  ],
});

export const DEFAULT_OWNED = ['char_bit', 'trail_none'];
export const DEFAULT_EQUIPPED = { character: 'char_bit', trail: 'trail_none' };
export const POWERUP_IDS = SHOP.powerups.map(p => p.id);
/** Powerups that may be consumed at run start (revive is used mid-run). */
export const START_POWERUPS = ['headstart', 'magnet', 'shield'];

/** { kind: 'character'|'trail'|'powerup', item } or null. */
export function findShopItem(itemId) {
  if (typeof itemId !== 'string') return null;
  for (const [kind, list] of [['character', SHOP.characters], ['trail', SHOP.trails], ['powerup', SHOP.powerups]]) {
    const item = list.find(i => i.id === itemId);
    if (item) return { kind, item };
  }
  return null;
}

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  coinPoints: 1,
  boxPoints: 10,
  stagePoints: [20, 20, 20, 20, 20, 50],
  maxCoinsPerStage: 90,
  maxBoxesPerStage: 3,
  stageMinSeconds: 50, // stages 1-5
  finalMinSeconds: 50, // stage 6
  streakBonusPerDay: 0.1,
  streakBonusMax: 0.5,
});

const num = (v, def, min, max) => {
  const n = Number(v);
  if (v === '' || v === null || v === undefined || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};
const int = (v, def, min, max) => Math.round(num(v, def, min, max));
const bool = (v, def) => {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'boolean') return v;
  return ['true', 'on', '1', 'yes'].includes(String(v).toLowerCase());
};

/** Settings with every value present and inside sane bounds. */
export function normalizeSettings(input = {}) {
  const d = DEFAULT_SETTINGS;
  const s = input && typeof input === 'object' ? input : {};
  let stagePoints = Array.isArray(s.stagePoints) ? s.stagePoints : d.stagePoints;
  stagePoints = Array.from({ length: STAGE_COUNT }, (_, i) => int(stagePoints[i], d.stagePoints[i], 0, 10000));
  return {
    enabled: bool(s.enabled, d.enabled),
    coinPoints: int(s.coinPoints, d.coinPoints, 0, 100),
    boxPoints: int(s.boxPoints, d.boxPoints, 0, 1000),
    stagePoints,
    maxCoinsPerStage: int(s.maxCoinsPerStage, d.maxCoinsPerStage, 0, 1000),
    maxBoxesPerStage: int(s.maxBoxesPerStage, d.maxBoxesPerStage, 0, 50),
    stageMinSeconds: int(s.stageMinSeconds, d.stageMinSeconds, 5, 600),
    finalMinSeconds: int(s.finalMinSeconds, d.finalMinSeconds, 5, 600),
    streakBonusPerDay: num(s.streakBonusPerDay, d.streakBonusPerDay, 0, 1),
    streakBonusMax: num(s.streakBonusMax, d.streakBonusMax, 0, 1),
  };
}

/**
 * Streak bonus multiplier for a streak of `count` consecutive days: day 1 has
 * no bonus, each further day adds streakBonusPerDay, capped at streakBonusMax.
 * With the defaults: day 1 0%, day 2 10%, ... day 6+ 50%.
 */
export function streakBonus(count, settings = DEFAULT_SETTINGS) {
  const c = Math.max(0, Math.floor(Number(count) || 0));
  if (c <= 1) return 0;
  const raw = (c - 1) * settings.streakBonusPerDay;
  return Math.round(Math.min(settings.streakBonusMax, raw) * 100) / 100;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export function dayNumber(day) {
  const m = typeof day === 'string' ? DAY_RE.exec(day) : null;
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? Math.round(t / 86400000) : null;
}

/**
 * Daily streak on a run start. `today` is the user's local day (YYYY-MM-DD).
 * Same day: unchanged. Next day: +1. A missed day (or no usable record): 1.
 * A stored day ahead of today (clock/timezone change) is left as it is.
 */
export function nextStreak(streak, today) {
  const t = dayNumber(today);
  const count = Math.max(0, Math.floor(Number(streak?.count) || 0));
  const last = dayNumber(streak?.lastDay);
  if (t === null) return { count: Math.max(count, 1), lastDay: streak?.lastDay || null, changed: false };
  if (last === null || count < 1) return { count: 1, lastDay: today, changed: true };
  const diff = t - last;
  if (diff <= 0) return { count, lastDay: streak.lastDay, changed: false };
  if (diff === 1) return { count: count + 1, lastDay: today, changed: true };
  return { count: 1, lastDay: today, changed: true };
}

/** The streak as it should be shown today (0 once a day has been missed). */
export function liveStreakCount(streak, today) {
  const t = dayNumber(today);
  const last = dayNumber(streak?.lastDay);
  const count = Math.max(0, Math.floor(Number(streak?.count) || 0));
  if (t === null || last === null) return count;
  return t - last >= 2 ? 0 : count;
}

const toInt = v => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : 0;
};
const clampInt = (v, min, max) => Math.min(max, Math.max(min, toInt(v)));

/** Parse a stage number; null when it isn't 1..STAGE_COUNT. */
export function parseStage(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= STAGE_COUNT ? n : null;
}

/** Minimum seconds a stage must take, measured on the server clock. */
export function stageMinSeconds(stage, { headstartUsed = false } = {}, settings = DEFAULT_SETTINGS) {
  let min = stage === STAGE_COUNT ? settings.finalMinSeconds : settings.stageMinSeconds;
  if (stage === 1 && headstartUsed) min -= HEADSTART_SECONDS;
  return Math.max(0, min);
}

/**
 * Is this stage claim allowed right now? Pure check of a session document.
 * Returns { ok:true, prevAt } or { ok:false, status, code, message }, or
 * { ok:false, duplicate:claim } when the stage was already claimed (the
 * caller answers with the original result: claims are idempotent).
 */
export function checkStageClaim(session, stage, now = new Date(), settings = DEFAULT_SETTINGS) {
  if (!session) return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: 'Run not found.' };
  const s = parseStage(stage);
  if (!s) return { ok: false, status: 400, code: 'BAD_STAGE', message: 'Invalid stage.' };
  const claims = Array.isArray(session.stageClaims) ? session.stageClaims : [];
  const existing = claims.find(c => c.stage === s);
  if (existing) return { ok: false, duplicate: existing };
  if (session.ended) return { ok: false, status: 409, code: 'SESSION_ENDED', message: 'This run has ended.' };
  const started = new Date(session.startedAt).getTime();
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(started) || nowMs - started > SESSION_MAX_AGE_MS) {
    return { ok: false, status: 410, code: 'SESSION_EXPIRED', message: 'This run has expired.' };
  }
  const last = claims.reduce((m, c) => Math.max(m, c.stage), 0);
  if (s !== last + 1) return { ok: false, status: 409, code: 'STAGE_OUT_OF_ORDER', message: `Expected stage ${last + 1}.` };
  const prev = last === 0 ? started : new Date(claims.find(c => c.stage === last).at).getTime();
  const elapsed = (nowMs - prev) / 1000;
  const min = stageMinSeconds(s, { headstartUsed: (session.used || []).includes('headstart') }, settings);
  if (elapsed < min) {
    return { ok: false, status: 409, code: 'STAGE_TOO_FAST', message: 'Stage finished too quickly.', waitSec: Math.ceil(min - elapsed) };
  }
  return { ok: true, stage: s, prevAt: new Date(prev) };
}

/** Coins/boxes clamped to the per-stage caps (clamped, never rejected). */
export function clampCounts(coins, boxes, settings = DEFAULT_SETTINGS) {
  return {
    coins: clampInt(coins, 0, settings.maxCoinsPerStage),
    boxes: clampInt(boxes, 0, settings.maxBoxesPerStage),
  };
}

/** Points for one cleared stage, with the breakdown the app shows. */
export function computeStagePoints({ stage, coins, boxes, bonus = 0 }, settings = DEFAULT_SETTINGS) {
  const c = clampCounts(coins, boxes, settings);
  const stageBonus = settings.stagePoints[stage - 1] || 0;
  const b = Math.max(0, Number(bonus) || 0);
  const points = Math.round((c.coins * settings.coinPoints + c.boxes * settings.boxPoints + stageBonus) * (1 + b));
  return { points, breakdown: { coins: c.coins, boxes: c.boxes, stageBonus, streakBonus: b } };
}

/** Highest believable score for a run that reached `stageReached`. */
export function maxScore(stageReached, coinsTotal = 0) {
  const s = clampInt(stageReached, 1, STAGE_COUNT);
  let seconds = 0;
  for (let i = 0; i < s; i++) seconds += STAGE_DURATIONS[i];
  return seconds * SCORE_PER_SECOND + Math.max(0, toInt(coinsTotal)) * SCORE_PER_COIN + SCORE_MARGIN;
}

/**
 * The run result as stored. stageReached can't exceed one past the last
 * claimed stage (you die in the stage after the last one you cleared), and
 * coins can't exceed what the caps allow for the stages reached.
 */
export function plausibleRunResult({ score, stageReached, coinsTotal }, claimedStages = 0, settings = DEFAULT_SETTINGS) {
  const maxStage = Math.min(STAGE_COUNT, Math.max(1, claimedStages + 1));
  const stage = clampInt(stageReached, 1, maxStage);
  const coins = clampInt(coinsTotal, 0, settings.maxCoinsPerStage * stage);
  const s = clampInt(score, 0, maxScore(stage, coins));
  return { score: s, stageReached: stage, coinsTotal: coins };
}

/** UTC day key YYYY-MM-DD (shared leaderboard day). */
export function utcDay(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

/** ISO-8601 week key, e.g. "2026-W48". */
export function isoWeek(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow); // Thursday of this week
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

/**
 * Billboard events batch, cleaned: at most MAX_EVENTS_PER_CALL, well-formed
 * only, ids limited to `knownIds` (a Set of strings), merged per
 * billboard/stage/type. Returns [{ billboardId, stage, impressions, clicks }].
 */
export function normalizeBillboardEvents(events, knownIds) {
  if (!Array.isArray(events)) return [];
  const merged = new Map();
  for (const e of events.slice(0, MAX_EVENTS_PER_CALL)) {
    if (!e || typeof e !== 'object') continue;
    const id = typeof e.billboardId === 'string' ? e.billboardId.trim().toLowerCase() : '';
    if (!OBJECT_ID.test(id) || (knownIds && !knownIds.has(id))) continue;
    const stage = parseStage(e.stage);
    if (!stage) continue;
    if (e.type !== 'impression' && e.type !== 'click') continue;
    const count = e.count === undefined ? 1 : clampInt(e.count, 0, MAX_EVENT_COUNT);
    if (count < 1) continue;
    const key = `${id}|${stage}`;
    const row = merged.get(key) || { billboardId: id, stage, impressions: 0, clicks: 0 };
    if (e.type === 'impression') row.impressions = Math.min(MAX_EVENT_COUNT * MAX_EVENTS_PER_CALL, row.impressions + count);
    else row.clicks = Math.min(MAX_EVENT_COUNT * MAX_EVENTS_PER_CALL, row.clicks + count);
    merged.set(key, row);
  }
  return [...merged.values()];
}

/** Is a billboard servable right now? Active needs the agreement on file. */
export function isBillboardLive(b, now = new Date()) {
  if (!b || !b.active || !b.agreementOnFile || !b.imageUrl) return false;
  const t = new Date(now).getTime();
  if (b.startDate && new Date(b.startDate).getTime() > t) return false;
  if (b.endDate && new Date(b.endDate).getTime() < t) return false;
  return true;
}

/** One billboard per stage ("1".."6"), newest live one wins; null when none. */
export function pickBillboards(list, now = new Date()) {
  const out = {};
  for (let s = 1; s <= STAGE_COUNT; s++) out[String(s)] = null;
  const live = (list || []).filter(b => isBillboardLive(b, now))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  for (const b of live) {
    const key = String(b.stage);
    if (key in out && !out[key]) out[key] = b;
  }
  return out;
}

/** Validation errors for an admin billboard save ([] when valid). */
export function validateBillboard(b) {
  const errors = [];
  const isHttp = u => {
    try { const p = new URL(u); return p.protocol === 'http:' || p.protocol === 'https:'; } catch { return false; }
  };
  if (!b.brandName || !String(b.brandName).trim()) errors.push('Brand name is required.');
  if (String(b.brandName || '').length > 60) errors.push('Brand name is too long (max 60).');
  if (!b.targetUrl || !isHttp(b.targetUrl)) errors.push('Target URL must be an http(s) URL.');
  if (b.websiteUrl && !isHttp(b.websiteUrl)) errors.push('Website URL must be an http(s) URL.');
  if (!parseStage(b.stage)) errors.push('Stage must be 1 to 6.');
  if (b.active && !b.agreementOnFile) errors.push('Advertiser agreement on file is required to activate a billboard.');
  if (b.active && !b.imageUrl) errors.push('An image is required to activate a billboard.');
  if (b.startDate && b.endDate && new Date(b.endDate) < new Date(b.startDate)) errors.push('End date is before start date.');
  return errors;
}
