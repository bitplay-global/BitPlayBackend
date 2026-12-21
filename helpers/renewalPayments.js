/**
 * Money from pack renewals. Purchase holds only the first charge of each
 * subscription, so the dashboard's in-app-purchase total left every renewal out
 * (found 2026-12-21). syncCustomer (helpers/subscriptionGrants.js) calls
 * recordRenewal for the paid period RevenueCat reports, on every webhook and
 * timer run.
 */
import SubscriptionRenewal from '../models/SubscriptionRenewal.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The renewal row for one paid period, or null when the period is not a renewal
 * to count: sandbox, undated, or already in Purchase as a first-time purchase.
 * @param {object[]} purchases this customer's Purchase rows for this plan
 */
export function renewalRow({ customer, key, entry, plan, product, purchases }) {
  const paidAt = entry?.purchase_date ? new Date(entry.purchase_date) : null;
  if (!paidAt || Number.isNaN(paidAt.getTime()) || entry.is_sandbox === true || !purchases.length) return null;
  const tx = entry.store_transaction_id ? String(entry.store_transaction_id) : null;
  if (purchases.some(p => (tx && p.store_transaction_id === tx) ||
      Math.abs(new Date(p.purchase_date) - paidAt) < DAY_MS)) return null;
  // The subscription's first charge, on an old Purchase row that has no
  // transaction id and may be dated when it was reported instead.
  const first = entry.original_purchase_date && new Date(entry.original_purchase_date).getTime() === paidAt.getTime();
  if (first && purchases.some(p => !p.store_transaction_id)) return null;

  const original = purchases[0];
  const amount = Number(entry.price?.amount);
  const known = entry.price?.amount != null && Number.isFinite(amount) && amount >= 0 && !!entry.price.currency;
  return {
    user: original.user, plan_id: plan._id, product_identifier: product,
    rc_customer_id: customer, rc_key: key, store_transaction_id: tx,
    price_paid: known ? amount : Number(original.price_paid) || 0,
    currency: known ? entry.price.currency : original.currency,
    price_estimated: !known,
    purchase_date: paidAt,
    status: entry.refunded_at ? 'refunded' : 'completed',
  };
}

/** Saves the row once; a later refund updates it. @returns {Promise<boolean>} true when new */
export async function saveRenewal(row) {
  const { rc_customer_id, rc_key, purchase_date, status, ...rest } = row;
  const update = () => SubscriptionRenewal.updateOne(
    { rc_customer_id, rc_key, purchase_date },
    { $set: { status }, $setOnInsert: rest },
    { upsert: true },
  );
  try {
    return (await update()).upsertedCount > 0;
  } catch (err) {
    if (err?.code !== 11000) throw err; // the webhook and the timer raced
    await update();
    return false;
  }
}

export async function recordRenewal(args) {
  const row = renewalRow(args);
  return row ? saveRenewal(row) : false;
}
