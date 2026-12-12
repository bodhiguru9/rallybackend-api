const { getDB } = require('../../config/database');
const {
  validateWhatsappGroup,
  isRouteOwner,
  ownerFilter,
  deleteGroupImage,
} = require('../../utils/whatsappGroup');

/**
 * @desc    Update a WhatsApp group for an organiser
 * @route   PATCH /api/users/:id/whatsapp-groups/:groupId
 * @access  Private (Organiser only)
 */
const updateWhatsappGroup = async (req, res, next) => {
  try {
    const { id, groupId } = req.params;

    if (!isRouteOwner(req.user, id)) {
      return res.status(403).json({ success: false, error: 'Unauthorized to update WhatsApp groups for this user' });
    }
    if (req.user.userType !== 'organiser') {
      return res.status(403).json({ success: false, error: 'Only organisers can update WhatsApp groups' });
    }

    const { error, value } = validateWhatsappGroup(req.body, { partial: true, user: req.user });
    if (error) {
      return res.status(400).json({ success: false, error });
    }

    const set = {};
    if (value.name !== undefined) {set['whatsappGroups.$.name'] = value.name;}
    if (value.link !== undefined) {set['whatsappGroups.$.link'] = value.link;}
    if (value.image !== undefined) {set['whatsappGroups.$.image'] = value.image;}
    set['whatsappGroups.$.updatedAt'] = new Date();

    const usersCollection = getDB().collection('users');
    const filter = ownerFilter(req.user);

    const before = await usersCollection.findOneAndUpdate(
      { ...filter, 'whatsappGroups.id': groupId },
      { $set: set },
      { returnDocument: 'before' },
    );
    const beforeUser = before && (before.value !== undefined ? before.value : before);

    if (!beforeUser) {
      return res.status(404).json({ success: false, error: 'WhatsApp group not found' });
    }

    // Clean up the replaced/removed image
    if (value.image !== undefined) {
      const previous = (beforeUser.whatsappGroups || []).find((g) => g.id === groupId);
      if (previous?.image && previous.image !== value.image) {
        await deleteGroupImage(previous.image);
      }
    }

    const updatedUser = await usersCollection.findOne(filter);
    return res.status(200).json({
      success: true,
      data: { whatsappGroups: updatedUser?.whatsappGroups || [] },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { updateWhatsappGroup };
