/**
 * Refund for the Play Points shop price cut of 2026-12-16: players who bought
 * a permanent item at the old price get the difference back in points.
 *
 *   node scripts/refund-shop-price-cut.js plan  <file>   # read-only; run just BEFORE the new prices go live
 *   node scripts/refund-shop-price-cut.js apply <file>   # credits the saved plan
 *
 * Safe to run `apply` again: each wallet is credited and marked in one atomic
 * update (RunnerProfile.adjustments[].key), so nobody is paid twice.
 * lifetimePoints is left alone: this is money back, not points earned.
 *
 * Mazes can also be unlocked by playing. A Chase maze counts as bought only if
 * the player never reached the level that unlocks it. Snake mazes are left
 * out: the web server logs show no Snake maze was ever bought.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';

export const KEY = 'shop-price-cut-2026-12-16';

/** id: [old price, new price] */
export const PRICES = {
  char_nova: [2000, 300], char_volt: [5000, 1200], char_aurum: [12000, 3000],
  trail_spark: [1000, 150], trail_flame: [3000, 600], trail_prism: [7000, 2000],
  match_theme_ice: [1500, 200], match_theme_gold: [4000, 800], match_theme_neon: [6000, 1500],
  snake_skin_neon: [1500, 200], snake_skin_gold: [4000, 800], snake_skin_rainbow: [9000, 2500],
  snake_theme_midnight: [1000, 150], snake_theme_sunset: [2500, 400], snake_free_continue: [5000, 1500],
  chase_skin_gold: [2000, 200], chase_skin_neon: [4000, 800], chase_skin_prism: [9000, 2500],
  chase_theme_matrix: [2500, 300], chase_theme_sunset: [2500, 300],
  chase_life_1: [3000, 800], chase_life_2: [8000, 2000],
};
export const CHASE_MAZES = { circuit: ['grid', 1000, 200], vault: ['circuit', 2000, 400], orbit: ['vault', 3000, 700], core: ['orbit', 5000, 1200] };
const CHASE_UNLOCK_LEVEL = 3;

export async function buildPlan(db) {
  const byUser = new Map();
  const add = (user, item, points) => {
    const e = byUser.get(user) || { user, points: 0, items: [] };
    e.points += points; e.items.push(item); byUser.set(user, e);
  };
  for (const c of ['runnerprofiles', 'matchprofiles', 'snakeprofiles', 'chaseprofiles']) {
    for (const p of await db.collection(c).find({}).toArray()) {
      for (const id of new Set(p.owned || [])) if (PRICES[id]) add(String(p.user), id, PRICES[id][0] - PRICES[id][1]);
      if (c !== 'chaseprofiles') continue;
      for (const m of new Set(p.unlockedMazes || [])) {
        const d = CHASE_MAZES[m];
        if (d && (p.bestLevel?.[d[0]] || 0) < CHASE_UNLOCK_LEVEL) add(String(p.user), `maze_${m}`, d[1] - d[2]);
      }
    }
  }
  return [...byUser.values()];
}

export async function applyPlan(db, plan, now = new Date()) {
  const out = { credited: 0, points: 0, already: 0, missing: 0 };
  for (const { user, points, items } of plan) {
    if (!Number.isInteger(points) || points <= 0) continue;
    const r = await db.collection('runnerprofiles').updateOne(
      { user, 'adjustments.key': { $ne: KEY } },
      { $inc: { points }, $push: { adjustments: { key: KEY, points, items, at: now } } },
    );
    if (r.modifiedCount) { out.credited++; out.points += points; }
    else if (await db.collection('runnerprofiles').findOne({ user })) out.already++;
    else out.missing++;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file] = process.argv.slice(2);
  if (!['plan', 'apply'].includes(mode) || !file) { console.error('usage: plan|apply <file>'); process.exit(1); }
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  if (mode === 'plan') {
    const plan = await buildPlan(db);
    fs.writeFileSync(file, JSON.stringify(plan, null, 1), { flag: 'wx' });
    for (const p of plan) console.log(`...${p.user.slice(-6)}  +${p.points}  ${p.items.join(', ')}`);
    console.log(`${plan.length} players, ${plan.reduce((a, p) => a + p.points, 0)} points`);
  } else console.log(await applyPlan(db, JSON.parse(fs.readFileSync(file, 'utf8'))));
  await mongoose.disconnect();
}
