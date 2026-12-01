const User = require('../../models/User');

/**
 * @desc    Get sponsors for an organiser
 * @route   GET /api/users/:id/sponsors
 * @access  Private (any authenticated user). Sponsors can carry discount codes,
 *          so this is intentionally NOT part of any public profile payload.
 */
const getSponsors = async (req, res, next) => {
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
      return res.status(200).json({ success: true, data: { sponsors: [] } });
    }

    return res.status(200).json({ success: true, data: { sponsors: user.sponsors || [] } });
  } catch (error) {
    next(error);
  }
};

module.exports = { getSponsors };
