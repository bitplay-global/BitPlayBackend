/**
 * Admin: Bit Runner (/admin/runner). Settings, directly sold billboards,
 * billboard analytics and a small leaderboard view. Mounted by routes/admin.js
 * behind its requireAuth.
 *
 * Billboards: "Fetch preview" reads a brand's page through the SSRF guard
 * (helpers/ssrfGuard.js) and only fills the form; nothing is published until
 * the admin saves. On save, a remote image is copied into
 * public/uploads/runner/ so the app never loads third-party URLs. A billboard
 * can only be active with the advertiser agreement on file.
 */
import express from 'express';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import RunnerBillboard from '../models/RunnerBillboard.js';
import RunnerAdEvent, { RunnerAdUnique } from '../models/RunnerAdEvent.js';
import RunnerScore from '../models/RunnerScore.js';
import RunnerSession from '../models/RunnerSession.js';
import RunnerProfile from '../models/RunnerProfile.js';
import { getRunnerSettings, setRunnerSettings, clearRunnerCache } from '../helpers/runnerSettings.js';
import { validateBillboard, utcDay, STAGE_COUNT } from '../helpers/runnerRules.js';
import { safeFetch, parsePageMeta, sniffImageType, UnsafeUrlError } from '../helpers/ssrfGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RUNNER_UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'runner');
const UPLOAD_PREFIX = '/uploads/runner/';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

async function storeImage(buf) {
  const type = sniffImageType(buf);
  if (!type) throw new UnsafeUrlError('Image must be PNG, JPG or WebP.');
  if (buf.length > MAX_IMAGE_BYTES) throw new UnsafeUrlError('Image must be 2 MB or smaller.');
  await fs.mkdir(RUNNER_UPLOAD_DIR, { recursive: true });
  const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${type}`;
  await fs.writeFile(path.join(RUNNER_UPLOAD_DIR, name), buf);
  return UPLOAD_PREFIX + name;
}

/** A stored path stays; a remote http(s) image is copied in; anything else is refused. */
async function localizeImage(u) {
  const v = String(u || '').trim();
  if (!v) return '';
  if (v.startsWith(UPLOAD_PREFIX) && /^[\w.-]+$/.test(v.slice(UPLOAD_PREFIX.length))) return v;
  if (!/^https?:\/\//i.test(v)) throw new UnsafeUrlError('Image must be an uploaded file or an http(s) URL.');
  const r = await safeFetch(v, { maxBytes: MAX_IMAGE_BYTES, accept: 'image/png,image/jpeg,image/webp,image/*;q=0.8' });
  if (r.status !== 200) throw new UnsafeUrlError(`Image download failed (HTTP ${r.status}).`);
  return storeImage(r.body);
}

async function removeLocalImage(u) {
  if (typeof u !== 'string' || !u.startsWith(UPLOAD_PREFIX)) return;
  const name = u.slice(UPLOAD_PREFIX.length);
  if (!/^[\w.-]+$/.test(name)) return;
  await fs.unlink(path.join(RUNNER_UPLOAD_DIR, name)).catch(() => {});
}

const parseDay = (v, endOfDay) => {
  if (typeof v !== 'string' || !DAY_RE.test(v)) return null;
  const d = new Date(`${v}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};
const checked = v => v === true || v === 'true' || v === 'on' || v === '1';

function dateRange(query) {
  const today = utcDay();
  const to = typeof query.to === 'string' && DAY_RE.test(query.to) ? query.to : today;
  const from = typeof query.from === 'string' && DAY_RE.test(query.from)
    ? query.from
    : utcDay(new Date(new Date(`${to}T00:00:00Z`).getTime() - 6 * 86400000));
  return from <= to ? { from, to } : { from: to, to: from };
}

/** Impressions, unique players, clicks and CTR per billboard and per stage. */
async function analytics({ from, to }) {
  const match = { day: { $gte: from, $lte: to } };
  const [byBillboard, byStage, uniqByBillboard, uniqByStage, uniqTotal] = await Promise.all([
    RunnerAdEvent.aggregate([{ $match: match }, { $group: { _id: '$billboard', impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' } } }]),
    RunnerAdEvent.aggregate([{ $match: match }, { $group: { _id: '$stage', impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' } } }]),
    RunnerAdUnique.aggregate([{ $match: match }, { $group: { _id: { b: '$billboard', u: '$user' } } }, { $group: { _id: '$_id.b', n: { $sum: 1 } } }]),
    RunnerAdUnique.aggregate([{ $match: match }, { $group: { _id: { s: '$stage', u: '$user' } } }, { $group: { _id: '$_id.s', n: { $sum: 1 } } }]),
    RunnerAdUnique.aggregate([{ $match: match }, { $group: { _id: '$user' } }, { $count: 'n' }]),
  ]);
  const ids = byBillboard.map(r => r._id);
  const boards = await RunnerBillboard.find({ _id: { $in: ids } }, { brandName: 1, stage: 1 }).lean();
  const nameOf = new Map(boards.map(b => [String(b._id), b]));
  const uB = new Map(uniqByBillboard.map(r => [String(r._id), r.n]));
  const uS = new Map(uniqByStage.map(r => [r._id, r.n]));
  const ctr = (c, i) => (i > 0 ? Math.round((c / i) * 10000) / 100 : 0);
  const billboards = byBillboard.map(r => ({
    id: String(r._id),
    brandName: nameOf.get(String(r._id))?.brandName || '(deleted billboard)',
    stage: nameOf.get(String(r._id))?.stage || null,
    impressions: r.impressions,
    uniquePlayers: uB.get(String(r._id)) || 0,
    clicks: r.clicks,
    ctr: ctr(r.clicks, r.impressions),
  })).sort((a, b) => b.impressions - a.impressions);
  const stageMap = new Map(byStage.map(r => [r._id, r]));
  const stages = Array.from({ length: STAGE_COUNT }, (_, i) => {
    const r = stageMap.get(i + 1) || { impressions: 0, clicks: 0 };
    return { stage: i + 1, impressions: r.impressions, uniquePlayers: uS.get(i + 1) || 0, clicks: r.clicks, ctr: ctr(r.clicks, r.impressions) };
  });
  const totals = billboards.reduce((t, r) => ({ impressions: t.impressions + r.impressions, clicks: t.clicks + r.clicks }), { impressions: 0, clicks: 0 });
  totals.uniquePlayers = uniqTotal[0]?.n || 0;
  totals.ctr = ctr(totals.clicks, totals.impressions);
  return { billboards, stages, totals };
}

async function leaderboards() {
  const today = utcDay();
  const [todayTop, allTop, runsStarted, runsFinished] = await Promise.all([
    RunnerScore.aggregate([
      { $match: { day: today } },
      { $sort: { score: -1, at: 1 } },
      { $group: { _id: '$user', score: { $first: '$score' }, stageReached: { $first: '$stageReached' }, name: { $first: '$name' }, at: { $first: '$at' } } },
      { $sort: { score: -1, at: 1 } },
      { $limit: 20 },
    ]),
    RunnerProfile.find({ bestScore: { $gt: 0 } }, { user: 1, name: 1, bestScore: 1, bestStage: 1 }).sort({ bestScore: -1 }).limit(20).lean(),
    RunnerSession.countDocuments({ startedAt: { $gte: new Date(`${today}T00:00:00Z`) } }),
    RunnerScore.countDocuments({ day: today }),
  ]);
  return {
    today: todayTop.map(r => ({ user: r._id, name: r.name, score: r.score, stageReached: r.stageReached })),
    allTime: allTop.map(r => ({ user: r.user, name: r.name, score: r.bestScore, stageReached: r.bestStage })),
    runsStarted,
    runsFinished,
  };
}

export default function runnerAdminRouter(requireAuth) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/', async (req, res) => {
    const flash = { message: req.session.runnerMessage || null, error: req.session.runnerError || null };
    req.session.runnerMessage = null;
    req.session.runnerError = null;
    const range = dateRange(req.query);
    try {
      const [settings, billboards, stats, lb] = await Promise.all([
        getRunnerSettings(),
        RunnerBillboard.find().sort({ stage: 1, createdAt: -1 }).lean(),
        analytics(range),
        leaderboards(),
      ]);
      res.render('runner', { title: 'Bit Runner', user: req.session.adminUser, settings, billboards, stats, lb, range, flash });
    } catch (err) {
      console.error('[Admin Runner] load error:', err);
      res.status(500).send('Failed to load Bit Runner admin.');
    }
  });

  router.post('/settings', async (req, res) => {
    try {
      const b = req.body || {};
      await setRunnerSettings({
        enabled: checked(b.enabled),
        coinPoints: b.coinPoints,
        boxPoints: b.boxPoints,
        stagePoints: Array.from({ length: STAGE_COUNT }, (_, i) => b[`stagePoints${i + 1}`]),
        maxCoinsPerStage: b.maxCoinsPerStage,
        maxBoxesPerStage: b.maxBoxesPerStage,
        stageMinSeconds: b.stageMinSeconds,
        finalMinSeconds: b.finalMinSeconds,
        streakBonusPerDay: b.streakBonusPerDay,
        streakBonusMax: b.streakBonusMax,
      });
      req.session.runnerMessage = 'Bit Runner settings saved.';
    } catch (err) {
      console.error('[Admin Runner] settings save error:', err);
      req.session.runnerError = 'Failed to save settings.';
    }
    res.redirect('/admin/runner');
  });

  // Reads a brand page (SSRF-guarded) and returns what it found. Fills the
  // form only; the admin reviews and saves.
  router.post('/fetch-preview', async (req, res) => {
    try {
      const r = await safeFetch(req.body?.url, { maxBytes: 1024 * 1024, truncate: true, accept: 'text/html,application/xhtml+xml' });
      if (r.status >= 400) return res.status(422).json({ success: false, message: `The site answered HTTP ${r.status}.` });
      if (r.contentType && !/html|xml/.test(r.contentType)) return res.status(422).json({ success: false, message: 'That URL is not a web page.' });
      const meta = parsePageMeta(r.body.toString('utf8'), r.finalUrl);
      return res.json({ success: true, finalUrl: r.finalUrl, ...meta });
    } catch (err) {
      const msg = err instanceof UnsafeUrlError ? err.message : 'Could not fetch that page.';
      if (!(err instanceof UnsafeUrlError)) console.error('[Admin Runner] fetch-preview error:', err);
      return res.status(400).json({ success: false, message: msg });
    }
  });

  // Custom image: a data URL from the file input (png/jpg/webp, <= 2 MB).
  router.post('/upload-image', async (req, res) => {
    try {
      const m = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(req.body?.dataUrl || ''));
      if (!m) return res.status(400).json({ success: false, message: 'Image must be PNG, JPG or WebP.' });
      const buf = Buffer.from(m[2], 'base64');
      const url = await storeImage(buf);
      return res.json({ success: true, url });
    } catch (err) {
      const msg = err instanceof UnsafeUrlError ? err.message : 'Upload failed.';
      if (!(err instanceof UnsafeUrlError)) console.error('[Admin Runner] upload error:', err);
      return res.status(400).json({ success: false, message: msg });
    }
  });

  // Create (no id) or update a billboard. JSON in, JSON out.
  router.post('/billboards', async (req, res) => {
    const b = req.body || {};
    const id = typeof b.id === 'string' && mongoose.Types.ObjectId.isValid(b.id) ? b.id : null;
    const data = {
      brandName: String(b.brandName || '').trim(),
      websiteUrl: String(b.websiteUrl || '').trim(),
      targetUrl: String(b.targetUrl || '').trim(),
      title: String(b.title || '').trim().slice(0, 200),
      imageUrl: String(b.imageUrl || '').trim(),
      logoUrl: String(b.logoUrl || '').trim(),
      stage: Number(b.stage),
      active: checked(b.active),
      agreementOnFile: checked(b.agreementOnFile),
      startDate: parseDay(b.startDate, false),
      endDate: parseDay(b.endDate, true),
    };
    const errors = validateBillboard(data);
    if (errors.length) return res.status(400).json({ success: false, errors });
    const warnings = [];
    try {
      const existing = id ? await RunnerBillboard.findById(id) : null;
      if (id && !existing) return res.status(404).json({ success: false, errors: ['Billboard not found.'] });
      try {
        data.imageUrl = await localizeImage(data.imageUrl);
      } catch (err) {
        return res.status(400).json({ success: false, errors: [`Image: ${err.message}`] });
      }
      try {
        data.logoUrl = await localizeImage(data.logoUrl);
      } catch (err) {
        data.logoUrl = '';
        warnings.push(`Logo not saved (${err.message}). Upload a PNG/JPG/WebP logo if you want one.`);
      }
      if (data.active && !data.imageUrl) return res.status(400).json({ success: false, errors: ['An image is required to activate a billboard.'] });
      const doc = existing || new RunnerBillboard();
      const oldImages = existing ? [existing.imageUrl, existing.logoUrl] : [];
      Object.assign(doc, data);
      await doc.save(); // the model refuses active without agreementOnFile too
      for (const u of oldImages) if (u && u !== doc.imageUrl && u !== doc.logoUrl) await removeLocalImage(u);
      clearRunnerCache();
      return res.json({ success: true, id: String(doc._id), warnings });
    } catch (err) {
      if (err.name === 'ValidationError') {
        return res.status(400).json({ success: false, errors: Object.values(err.errors).map(e => e.message) });
      }
      console.error('[Admin Runner] billboard save error:', err);
      return res.status(500).json({ success: false, errors: ['Failed to save billboard.'] });
    }
  });

  router.post('/billboards/:id/delete', async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new Error('bad id');
      const doc = await RunnerBillboard.findByIdAndDelete(req.params.id);
      if (doc) {
        await removeLocalImage(doc.imageUrl);
        await removeLocalImage(doc.logoUrl);
      }
      clearRunnerCache();
      req.session.runnerMessage = 'Billboard deleted. Its analytics are kept.';
    } catch (err) {
      console.error('[Admin Runner] delete error:', err);
      req.session.runnerError = 'Failed to delete billboard.';
    }
    res.redirect('/admin/runner');
  });

  return router;
}
