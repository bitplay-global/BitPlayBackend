// Bit Runner billboard analytics. RunnerAdEvent: one row per billboard/stage/
// UTC day with impression and click totals. RunnerAdUnique: one row per
// player who saw or tapped a billboard on that stage that day, so unique
// players can be counted over any date range.
import mongoose from 'mongoose';

const RunnerAdEventSchema = new mongoose.Schema({
  billboard: { type: mongoose.Schema.Types.ObjectId, ref: 'RunnerBillboard', required: true },
  stage: { type: Number, required: true },
  day: { type: String, required: true }, // UTC YYYY-MM-DD
  impressions: { type: Number, default: 0 },
  clicks: { type: Number, default: 0 },
});
RunnerAdEventSchema.index({ billboard: 1, stage: 1, day: 1 }, { unique: true });
RunnerAdEventSchema.index({ day: 1 });

const RunnerAdUniqueSchema = new mongoose.Schema({
  billboard: { type: mongoose.Schema.Types.ObjectId, ref: 'RunnerBillboard', required: true },
  stage: { type: Number, required: true },
  day: { type: String, required: true },
  user: { type: String, required: true },
});
RunnerAdUniqueSchema.index({ billboard: 1, stage: 1, day: 1, user: 1 }, { unique: true });
RunnerAdUniqueSchema.index({ day: 1 });

export const RunnerAdUnique = mongoose.models.RunnerAdUnique || mongoose.model('RunnerAdUnique', RunnerAdUniqueSchema);
export default mongoose.models.RunnerAdEvent || mongoose.model('RunnerAdEvent', RunnerAdEventSchema);
