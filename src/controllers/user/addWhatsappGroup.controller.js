const crypto = require('crypto');
const { getDB } = require('../../config/database');
const {
  validateWhatsappGroup,
  isRouteOwner,
  ownerFilter,
  deleteGroupImage,
  MAX_WHATSAPP_GROUPS,
} = require('../../utils/whatsappGroup');

/**
 * @desc    Add a WhatsApp group for an organiser (max MAX_WHATSAPP_GROUPS)
 * @route   POST /api/users/:id/whatsapp-groups
 * @access  Private (Organiser only)
 */
const addWhatsappGroup = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!isRouteOwner(req.user, id)) {
      return res.status(403).json({ success: false, error: 'Unauthorized to add WhatsApp groups for this user' });
    }
    if (req.user.userType !== 'organiser') {
      return res.status(403).json({ success: false, error: 'Only organisers can add WhatsApp groups' });
    }

    const { error, value } = validateWhatsappGroup(req.body, { user: req.user });
    if (error) {
      return res.status(400).json({ success: false, error });
    }

    const group = {
      id: crypto.randomUUID(),
      name: value.name,
      link: value.link,
      image: value.image || null,
      createdAt: new Date(),
    };

    const usersCollection = getDB().collection('users');
    const filter = ownerFilter(req.user);

    // Atomic cap check + push
    const result = await usersCollection.findOneAndUpdate(
      {
        ...filter,
        $expr: { $lt: [{ $size: { $ifNull: ['$whatsappGroups', []] } }, MAX_WHATSAPP_GROUPS] },
      },
      { $push: { whatsappGroups: group } },
      { returnDocument: 'after' },
    );

    const updatedUser = result && (result.value !== undefined ? result.value : result);

    if (!updatedUser) {
      await deleteGroupImage(group.image);
      return res.status(409).json({
        success: false,
        error: `WhatsApp group limit reached. Maximum allowed is ${MAX_WHATSAPP_GROUPS}.`,
      });
    }

    return res.status(201).json({
      success: true,
      data: { whatsappGroups: updatedUser.whatsappGroups || [] },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { addWhatsappGroup };
