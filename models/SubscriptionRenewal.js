// models/SubscriptionRenewal.js
//
// One row per pack renewal the store charged for. For revenue reporting only
// (helpers/dashboardStats.js): hashpower follows SubscriptionGrant, never this.
// First-time purchases are in Purchase and are never repeated here.
import mongoose from 'mongoose';

const SubscriptionRenewalSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'users', required: true, index: true },
  plan_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPlan', required: true },
  product_identifier: { type: String, required: true },
  rc_customer_id: { type: String, required: true },
  rc_key: { type: String, required: true },
  store_transaction_id: { type: String, default: null },
  price_paid: { type: Number, required: true, min: 0 }, // 0 for a free period
  currency: { type: String, required: true },
  // RevenueCat gave no price for this period; it is the pack's earlier price.
  price_estimated: { type: Boolean, default: false },
  purchase_date: { type: Date, required: true, index: true },
  status: { type: String, enum: ['completed', 'refunded'], default: 'completed' },
}, { timestamps: true });

// One charge per subscription per period, however often it is synced.
SubscriptionRenewalSchema.index({ rc_customer_id: 1, rc_key: 1, purchase_date: 1 }, { unique: true });

export default mongoose.models.SubscriptionRenewal || mongoose.model('SubscriptionRenewal', SubscriptionRenewalSchema);
