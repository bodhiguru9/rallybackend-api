const { getDB } = require('../../config/database');
const { isRouteOwner, ownerFilter, deleteSponsorImage } = require('../../utils/sponsor');

/**
 * @desc    Delete a sponsor for an organiser
 * @route   DELETE /api/users/:id/sponsors/:sponsorId
 * @access  Private (Organiser only)
 */
const deleteSponsor = async (req, res, next) => {
  try {
    const { id, sponsorId } = req.params;

    if (!isRouteOwner(req.user, id)) {
      return res.status(403).json({ success: false, error: 'Unauthorized to delete sponsors for this user' });
    }
    if (req.user.userType !== 'organiser') {
      return res.status(403).json({ success: false, error: 'Only organisers can delete sponsors' });
    }

    const usersCollection = getDB().collection('users');
    const filter = ownerFilter(req.user);

    const before = await usersCollection.findOneAndUpdate(
      { ...filter, 'sponsors.id': sponsorId },
      { $pull: { sponsors: { id: sponsorId } } },
      { returnDocument: 'before' },
    );
    const beforeUser = before && (before.value !== undefined ? before.value : before);

    if (!beforeUser) {
      return res.status(404).json({ success: false, error: 'Sponsor not found' });
    }

    const removed = (beforeUser.sponsors || []).find((s) => s.id === sponsorId);
    await deleteSponsorImage(removed?.image);

    const updatedUser = await usersCollection.findOne(filter);
    return res.status(200).json({ success: true, data: { sponsors: updatedUser?.sponsors || [] } });
  } catch (err) {
    next(err);
  }
};

module.exports = { deleteSponsor };
