/**
 * Bit Runner settings (AppSettings key "runnerSettings") and the cached
 * /api/runner/config payload. Admin saves call clearRunnerCache() so changes
 * show at once.
 */
import AppSettings from '../models/AppSettings.js';
import RunnerBillboard from '../models/RunnerBillboard.js';
import { cached, clear } from './ttlCache.js';
import { normalizeSettings, pickBillboards, SHOP, STAGE_COUNT, STAGE_DURATIONS } from './runnerRules.js';

const KEY = 'runnerSettings';

export async function getRunnerSettings() {
  return cached('runner:settings', 60_000, async () => {
    const row = await AppSettings.findOne({ key: KEY }).lean();
    return normalizeSettings(row?.value || {});
  });
}

export async function setRunnerSettings(input) {
  const value = normalizeSettings(input);
  await AppSettings.findOneAndUpdate({ key: KEY }, { $set: { value } }, { upsert: true });
  clearRunnerCache();
  return value;
}

export function clearRunnerCache() {
  clear('runner:');
}

/** Absolute URL for an image stored as /uploads/... (already-absolute passes). */
export function absoluteUrl(u, base) {
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  return `${String(base || '').replace(/\/+$/, '')}/${String(u).replace(/^\/+/, '')}`;
}

/** Live billboards per stage, as stored (relative image paths). Cached 60 s. */
export async function getLiveBillboards() {
  return cached('runner:billboards', 60_000, async () => {
    const list = await RunnerBillboard.find({ active: true, agreementOnFile: true }).lean();
    return list;
  });
}

/** The /api/runner/config body. `base` makes image URLs absolute. */
export async function buildRunnerConfig(base, now = new Date()) {
  const [s, list] = await Promise.all([getRunnerSettings(), getLiveBillboards()]);
  const picked = pickBillboards(list, now); // re-checks dates and agreement on every request
  const billboards = {};
  for (const [stage, b] of Object.entries(picked)) {
    billboards[stage] = b ? {
      id: String(b._id),
      brandName: b.brandName,
      imageUrl: absoluteUrl(b.imageUrl, base),
      logoUrl: absoluteUrl(b.logoUrl, base),
      targetUrl: b.targetUrl,
    } : null;
  }
  return {
    success: true,
    enabled: s.enabled,
    stages: Array.from({ length: STAGE_COUNT }, (_, i) => ({ stage: i + 1, durationSec: STAGE_DURATIONS[i], points: s.stagePoints[i] })),
    coinPoints: s.coinPoints,
    boxPoints: s.boxPoints,
    maxCoinsPerStage: s.maxCoinsPerStage,
    maxBoxesPerStage: s.maxBoxesPerStage,
    streakBonusPerDay: s.streakBonusPerDay,
    streakBonusMax: s.streakBonusMax,
    shop: {
      characters: SHOP.characters.map(({ id, name, price }) => ({ id, name, price })),
      trails: SHOP.trails.map(({ id, name, price }) => ({ id, name, price })),
      powerups: SHOP.powerups.map(({ id, name, price, max }) => ({ id, name, price, max })),
    },
    billboards,
  };
}
