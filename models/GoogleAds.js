// models/GoogleAd.js
import mongoose from 'mongoose';

const GoogleAdSchema = new mongoose.Schema({
  platform: {
    type: String,
    required: true
  },
  ad_id: {
    type: String,
    required: true
  },
  // One row per platform + ad_type + production. Types read by GET
  // /api/google-ads/ids: rewarded_video, home_banner, gam_rewarded_video,
  // gam_home_banner, interstitial, gam_interstitial (optional; edited in admin Settings).
  ad_type: {
    type: String,
    required: true
  },
  production: {
    type: Boolean,
    default: false,
  },
});

export const AD_TYPES = ['rewarded_video', 'home_banner', 'gam_rewarded_video', 'gam_home_banner', 'interstitial', 'gam_interstitial'];

const GoogleAd = mongoose.models.GoogleAd || mongoose.model('GoogleAd', GoogleAdSchema);
export default GoogleAd;
