const crypto = require('crypto');
const { getDB } = require('../../config/database');
const {
  validateSponsor,
  isRouteOwner,
  ownerFilter,
  deleteSponsorImage,
  MAX_SPONSORS,
} = require('../../utils/sponsor');

/**
 * @desc    Add a sponsor for an organiser (max MAX_SPONSORS)
 * @route   POST /api/users/:id/sponsors
 * @access  Private (Organiser only)
 */
const addSponsor = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!isRouteOwner(req.user, id)) {
      return res.status(403).json({ success: false, error: 'Unauthorized to add sponsors for this user' });
    }
    if (req.user.userType !== 'organiser') {
      return res.status(403).json({ success: false, error: 'Only organisers can add sponsors' });
    }

    const { error, value } = validateSponsor(req.body, { user: req.user });
    if (error) {
      return res.status(400).json({ success: false, error });
    }

    const sponsor = {
      id: crypto.randomUUID(),
      title: value.title,
      instagram: value.instagram || null,
      description: value.description || null,
      link: value.link || null,
      image: value.image || null,
      createdAt: new Date(),
    };

    const usersCollection = getDB().collection('users');

    // Atomic cap check + push
    const result = await usersCollection.findOneAndUpdate(
      {
        ...ownerFilter(req.user),
        $expr: { $lt: [{ $size: { $ifNull: ['$sponsors', []] } }, MAX_SPONSORS] },
      },
      { $push: { sponsors: sponsor } },
      { returnDocument: 'after' },
    );

    const updatedUser = result && (result.value !== undefined ? result.value : result);

    if (!updatedUser) {
      await deleteSponsorImage(sponsor.image);
      return res.status(409).json({
        success: false,
        error: `Sponsor limit reached. Maximum allowed is ${MAX_SPONSORS}.`,
      });
    }

    return res.status(201).json({ success: true, data: { sponsors: updatedUser.sponsors || [] } });
  } catch (err) {
    next(err);
  }
};

module.exports = { addSponsor };
