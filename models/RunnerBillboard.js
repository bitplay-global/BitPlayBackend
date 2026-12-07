// Directly sold brand billboards shown in Bit Runner stages. A billboard can
// only be active with the advertiser agreement on file (also enforced when
// serving, see helpers/runnerRules.js isBillboardLive).
import mongoose from 'mongoose';

const RunnerBillboardSchema = new mongoose.Schema({
  brandName: { type: String, required: true, trim: true, maxlength: 60 },
  websiteUrl: { type: String, default: '' },
  targetUrl: { type: String, required: true },
  imageUrl: { type: String, default: '' }, // /uploads/runner/... (copied or uploaded)
  logoUrl: { type: String, default: '' },
  title: { type: String, default: '' },
  stage: { type: Number, required: true, min: 1, max: 6 },
  active: { type: Boolean, default: false },
  agreementOnFile: { type: Boolean, default: false },
  startDate: { type: Date, default: null },
  endDate: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

RunnerBillboardSchema.pre('validate', function (next) {
  if (this.active && !this.agreementOnFile) {
    this.invalidate('active', 'Advertiser agreement on file is required to activate a billboard.');
  }
  next();
});

RunnerBillboardSchema.index({ active: 1, stage: 1 });

export default mongoose.models.RunnerBillboard || mongoose.model('RunnerBillboard', RunnerBillboardSchema);
