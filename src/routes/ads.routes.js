/**
 * Public featured-ads routes. No auth: the home screen is shown to logged-out users too.
 * Ads are managed through /api/admin/ads.
 */
const express = require('express');
const router = express.Router();
const ads = require('../controllers/ads/ads.controller');

router.get('/', ads.getLiveAds);
router.post('/:id/events', ads.trackAdEvent);

module.exports = router;
