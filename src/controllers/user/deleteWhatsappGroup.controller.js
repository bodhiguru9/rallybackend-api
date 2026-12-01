const { getDB } = require('../../config/database');
const { isRouteOwner, ownerFilter, deleteGroupImage } = require('../../utils/whatsappGroup');

/**
 * @desc    Delete a WhatsApp group for an organiser
 * @route   DELETE /api/users/:id/whatsapp-groups/:groupId
 * @access  Private (Organiser only)
 */
const deleteWhatsappGroup = async (req, res, next) => {
  try {
    const { id, groupId } = req.params;

    if (!isRouteOwner(req.user, id)) {
      return res.status(403).json({ success: false, error: 'Unauthorized to delete WhatsApp groups for this user' });
    }
    if (req.user.userType !== 'organiser') {
      return res.status(403).json({ success: false, error: 'Only organisers can delete WhatsApp groups' });
    }

    const usersCollection = getDB().collection('users');
    const filter = ownerFilter(req.user);

    const before = await usersCollection.findOneAndUpdate(
      { ...filter, 'whatsappGroups.id': groupId },
      { $pull: { whatsappGroups: { id: groupId } } },
      { returnDocument: 'before' },
    );
    const beforeUser = before && (before.value !== undefined ? before.value : before);

    if (!beforeUser) {
      return res.status(404).json({ success: false, error: 'WhatsApp group not found' });
    }

    const removed = (beforeUser.whatsappGroups || []).find((g) => g.id === groupId);
    await deleteGroupImage(removed?.image);

    const updatedUser = await usersCollection.findOne(filter);
    return res.status(200).json({
      success: true,
      data: { whatsappGroups: updatedUser?.whatsappGroups || [] },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { deleteWhatsappGroup };
