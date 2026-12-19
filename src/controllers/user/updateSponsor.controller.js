const { getDB } = require('../../config/database');
const { validateSponsor, isRouteOwner, ownerFilter, deleteSponsorImage } = require('../../utils/sponsor');

/**
 * @desc    Update a sponsor for an organiser
 * @route   PATCH /api/users/:id/sponsors/:sponsorId
 * @access  Private (Organiser only)
 */
const updateSponsor = async (req, res, next) => {
  try {
    const { id, sponsorId } = req.params;

    if (!isRouteOwner(req.user, id)) {
      return res.status(403).json({ success: false, error: 'Unauthorized to update sponsors for this user' });
    }
    if (req.user.userType !== 'organiser') {
      return res.status(403).json({ success: false, error: 'Only organisers can update sponsors' });
    }

    const { error, value } = validateSponsor(req.body, { partial: true, user: req.user });
    if (error) {
      return res.status(400).json({ success: false, error });
    }

    const set = {};
    ['title', 'instagram', 'description', 'link', 'image'].forEach((field) => {
      if (value[field] !== undefined) {set[`sponsors.$.${field}`] = value[field];}
    });
    set['sponsors.$.updatedAt'] = new Date();

    const usersCollection = getDB().collection('users');
    const filter = ownerFilter(req.user);

    const before = await usersCollection.findOneAndUpdate(
      { ...filter, 'sponsors.id': sponsorId },
      { $set: set },
      { returnDocument: 'before' },
    );
    const beforeUser = before && (before.value !== undefined ? before.value : before);

    if (!beforeUser) {
      return res.status(404).json({ success: false, error: 'Sponsor not found' });
    }

    // Clean up the replaced/removed image
    if (value.image !== undefined) {
      const previous = (beforeUser.sponsors || []).find((s) => s.id === sponsorId);
      if (previous?.image && previous.image !== value.image) {
        await deleteSponsorImage(previous.image);
      }
    }

    const updatedUser = await usersCollection.findOne(filter);
    return res.status(200).json({ success: true, data: { sponsors: updatedUser?.sponsors || [] } });
  } catch (err) {
    next(err);
  }
};

module.exports = { updateSponsor };
