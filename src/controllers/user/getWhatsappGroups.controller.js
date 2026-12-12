const User = require('../../models/User');

/**
 * @desc    Get WhatsApp groups for an organiser
 * @route   GET /api/users/:id/whatsapp-groups
 * @access  Private (any authenticated user). Invite links act as access tokens,
 *          so this is intentionally NOT public and NOT part of any public profile payload.
 */
const getWhatsappGroups = async (req, res, next) => {
  try {
    const { id } = req.params;

    let user = null;
    if (!isNaN(id) && parseInt(id).toString() === id) {
      user = await User.findByUserId(id);
    }
    if (!user) {
      user = await User.findById(id);
    }

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    if (user.userType !== 'organiser') {
      return res.status(200).json({ success: true, data: { whatsappGroups: [] } });
    }

    return res.status(200).json({
      success: true,
      data: { whatsappGroups: user.whatsappGroups || [] },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = { getWhatsappGroups };
