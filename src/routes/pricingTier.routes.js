const express = require('express');
const router = express.Router();
const pricingTierController = require('../controllers/event/pricingTier.controller');
const { protect } = require('../middleware/auth');
const organiserOnly = require('../middleware/organiserOnly');

/**
 * SAVED PRICE TIERS (/api/pricing-tiers): the organiser's reusable list for the Tiers & Promos screen.
 * Tiers are added to this list automatically when they are saved on an event.
 */
router.get('/', protect, organiserOnly, pricingTierController.listSavedTiers);
router.delete('/:id', protect, organiserOnly, pricingTierController.deleteSavedTier);

module.exports = router;
