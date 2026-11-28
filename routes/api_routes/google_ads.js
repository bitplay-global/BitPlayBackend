// api_routes/google_ads.js
import express from "express";
import GoogleAds from '../../models/GoogleAds.js';
import { cached } from '../../helpers/ttlCache.js';

const router = express.Router();

router.get('/id/ios', async (req, res) => {
  try {
    const is_production = req.body.production;

    const ad_details = await GoogleAds.find().sort({ platform: "ios", production: is_production });
    res.status(200).json({ success: true, ad_details });
  } catch (err) {
    console.error('Error fetching subscription plans:', err);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
});

router.get('/id/android', async (req, res) => {
  try {
    const ad_details = await GoogleAds.find().sort({ platform: "android", production: is_production });
    res.status(200).json({ success: true, ad_details });
  } catch (err) {
    console.error('Error fetching subscription plans:', err);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
});

router.get('/ids', async (req, res) => {
  try {
    const { production } = req.query;
    const isProduction = production === 'true';

    const adDocs = await cached(`ads:${isProduction}`, 60_000, () => GoogleAds.find({ production: isProduction }).lean());
    // console.log("GoogleAds - AdDocs", adDocs);

    // interstitialId is optional: null until an admin sets one (Settings).
    const ads = {
      ios: { interstitialId: null, gamInterstitialId: null },
      android: { interstitialId: null, gamInterstitialId: null }
    };

    adDocs.forEach((ad) => {
      if (ad.ad_type === 'rewarded_video') {
        ads[ad.platform].rewardedVideoId = ad.ad_id;
      }
      if (ad.ad_type === 'home_banner') {
        ads[ad.platform].homeBannerId = ad.ad_id;
      }
      if (ad.ad_type === 'gam_rewarded_video') {
        ads[ad.platform].gamRewardedVideoId = ad.ad_id;
      }
      if (ad.ad_type === 'gam_home_banner') {
        ads[ad.platform].gamHomeBannerId = ad.ad_id;
      }
      if (ad.ad_type === 'interstitial' && ads[ad.platform]) {
        ads[ad.platform].interstitialId = ad.ad_id || null;
      }
      if (ad.ad_type === 'gam_interstitial' && ads[ad.platform]) {
        ads[ad.platform].gamInterstitialId = ad.ad_id || null;
      }
    });

    // console.log("GoogleAds - Ads: ", ads);

    // Free retries after a lost mini-game round before the app asks for a
    // video (app: services/gameRetryCredits.ts, default 2). Omitted unless set,
    // so the app's own default applies.
    const freeRetries = Number(process.env.GAME_FREE_RETRIES);
    const extra = Number.isInteger(freeRetries) && freeRetries >= 0 && freeRetries <= 10
      ? { gameFreeRetries: freeRetries } : {};

    res.status(200).json({ success: true, ads, ...extra });
  } catch (err) {
    console.error('Error fetching Google Ads IDs:', err);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
});

export default router;
