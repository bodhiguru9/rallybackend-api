const PricingTierTemplate = require('../../models/PricingTierTemplate');

const view = (t) => ({
  id: t._id.toString(),
  name: t.name,
  price: t.price,
  description: t.description || null,
  lastUsedAt: t.lastUsedAt || null,
});

/**
 * @desc    The organiser's saved price tiers (reusable on any of their events)
 * @route   GET /api/pricing-tiers
 * @access  Organiser
 */
const listSavedTiers = async (req, res, next) => {
  try {
    const tiers = await PricingTierTemplate.listForOrganiser(req.user.id);
    res.status(200).json({ success: true, data: { tiers: tiers.map(view) } });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Remove a saved tier from the organiser's list (events that used it keep their own copy)
 * @route   DELETE /api/pricing-tiers/:id
 * @access  Organiser
 */
const deleteSavedTier = async (req, res, next) => {
  try {
    const removed = await PricingTierTemplate.archive(req.user.id, req.params.id);
    if (!removed) {
      return res.status(404).json({ success: false, error: 'Saved price not found' });
    }
    res.status(200).json({ success: true, message: 'Saved price removed' });
  } catch (error) {
    next(error);
  }
};

module.exports = { listSavedTiers, deleteSavedTier };
