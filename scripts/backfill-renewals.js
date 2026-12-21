/**
 * Fills SubscriptionRenewal with renewals already charged, for the dashboard.
 * Lists only; add --apply to save. Safe to run again.
 *
 * Exact: the latest charge of each subscription, from RevenueCat. Earlier ones
 * come from the grant history kept since 2026-10-26, at the pack's known price
 * (marked price_estimated). Older renewals are not listed anywhere we can read
 * and are left out rather than guessed.
 * Run: node scripts/backfill-renewals.js [--apply]
 */
import 'dotenv/config';
import mongoose from 'mongoose';
mongoose.set('autoIndex', false); mongoose.set('autoCreate', false);
const { default: Purchase } = await import('../models/Purchase.js');
const { default: Plan } = await import('../models/SubscriptionPlan.js');
const { default: Grant } = await import('../models/SubscriptionGrant.js');
const { default: Renewal } = await import('../models/SubscriptionRenewal.js');
const { getSubscriber } = await import('../helpers/revenueCatVerify.js');
const { matchPlanProduct } = await import('../helpers/matchPlanProduct.js');
const { entryProduct } = await import('../helpers/subscriptionGrants.js');
const { renewalRow, saveRenewal } = await import('../helpers/renewalPayments.js');

export async function findRenewals({ log = console.warn } = {}) {
  const [plans, purchases, grants] = await Promise.all([Plan.find({}).lean(), Purchase.find({ revenuecat_customer_id: { $type: 'string', $ne: '' } }).sort({ purchase_date: 1 }).lean(), Grant.find({}).lean()]);
  const ids = [...new Set(purchases.map(p => p.revenuecat_customer_id))];
  const rows = new Map(); let errors = 0;
  const one = async customer => {
    let sub;
    try { sub = await getSubscriber(customer); } catch (err) { errors += 1; log(`skip ${customer}: ${err.code || err.message}`); return; }
    for (const [key, entry] of Object.entries(sub?.subscriptions || {})) {
      const product = entryProduct(key, entry);
      const plan = plans.find(p => matchPlanProduct(p, product) || matchPlanProduct(p, key));
      if (!plan) continue;
      const mine = purchases.filter(p => p.revenuecat_customer_id === customer && String(p.plan_id) === String(plan._id));
      const grant = grants.find(g => g.rc_customer_id === customer && g.rc_key === key);
      const base = { customer, key, plan, product, purchases: mine };
      const latest = new Date(entry.purchase_date).getTime();
      const earlier = [...new Set((grant?.history || []).filter(h => h.change !== 'off' && h.purchase_date).map(h => new Date(h.purchase_date).getTime()))].filter(t => t !== latest);
      const price = Number(entry.price?.amount) > 0 ? entry.price : undefined;
      for (const row of [renewalRow({ ...base, entry }), ...earlier.map(t => renewalRow({ ...base, entry: { purchase_date: new Date(t), price, is_sandbox: entry.is_sandbox } }))]) {
        if (!row) continue;
        if (row.purchase_date.getTime() !== latest) row.price_estimated = true;
        rows.set(`${customer}|${key}|${row.purchase_date.getTime()}`, row);
      }
    }
  };
  for (let i = 0; i < ids.length; i += 5) await Promise.all(ids.slice(i, i + 5).map(one));
  return { rows: [...rows.values()].sort((a, b) => a.purchase_date - b.purchase_date), customers: ids.length, errors };
}

if (process.argv[1]?.endsWith('backfill-renewals.js')) {
  await mongoose.connect(process.env.MONGODB_URI);
  const { rows, customers, errors } = await findRenewals();
  for (const r of rows) console.log(`${r.purchase_date.toISOString().slice(0, 16)} ${r.product_identifier} ${r.price_paid} ${r.currency}${r.price_estimated ? ' (estimated)' : ''} ${r.status}`);
  console.log(`${rows.length} renewals from ${customers} customers, ${errors} not readable`);
  if (process.argv.includes('--apply')) {
    await Renewal.createIndexes();
    let added = 0; for (const r of rows) added += (await saveRenewal(r)) ? 1 : 0;
    console.log(`saved ${added} new, ${rows.length - added} already there`);
  } else console.log('Listed only. Add --apply to save.');
  await mongoose.disconnect(); process.exit(errors ? 1 : 0);
}
