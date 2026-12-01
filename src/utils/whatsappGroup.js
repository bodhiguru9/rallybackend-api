const { ObjectId } = require('mongodb');
const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { s3Client, S3_CONFIG } = require('../config/s3');
const { isOwnedSnapUrl, extractS3Key } = require('./snapUrl');

const WHATSAPP_INVITE_REGEX = /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]+\/?(\?.*)?$/;
const MAX_GROUP_NAME_LENGTH = 60;
const MAX_WHATSAPP_GROUPS = 5; // Matches the Figma copy "You can add up to 5 WhatsApp groups"

/**
 * Validate and normalise a WhatsApp group payload.
 * `image` is optional: an S3 URL from POST /api/upload/snaps (owned by the user), or null/'' to clear it.
 * @param {{name?: any, link?: any, image?: any}} body
 * @param {{partial?: boolean, user?: {userId?: any, id?: any}}} [opts] partial=true allows omitting fields (PATCH)
 * @returns {{ error?: string, value?: {name?: string, link?: string, image?: string|null} }}
 */
const validateWhatsappGroup = (body = {}, { partial = false, user } = {}) => {
  const value = {};

  if (body.name !== undefined || !partial) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {return { error: 'Group name is required' };}
    if (name.length > MAX_GROUP_NAME_LENGTH) {
      return { error: `Group name must be at most ${MAX_GROUP_NAME_LENGTH} characters` };
    }
    value.name = name;
  }

  if (body.link !== undefined || !partial) {
    const link = typeof body.link === 'string' ? body.link.trim() : '';
    if (!WHATSAPP_INVITE_REGEX.test(link)) {
      return { error: 'Link must be a WhatsApp group invite link (https://chat.whatsapp.com/...)' };
    }
    value.link = link;
  }

  if (body.image !== undefined) {
    if (body.image === null || body.image === '') {
      value.image = null;
    } else if (typeof body.image === 'string' && user && isOwnedSnapUrl(body.image, user.userId, user.id)) {
      value.image = body.image;
    } else {
      return { error: 'Image is invalid or not owned by this user' };
    }
  }

  if (partial && Object.keys(value).length === 0) {
    return { error: 'Nothing to update' };
  }

  return { value };
};

/**
 * Is the authenticated user the owner of the :id in the route?
 * Accepts sequential userId or Mongo ObjectId (same as snaps controllers).
 */
const isRouteOwner = (user, id) =>
  (user?.userId != null && String(user.userId) === String(id)) ||
  (user?.id && String(user.id) === String(id));

/** Mongo filter for the authenticated user's document. */
const ownerFilter = (user) =>
  user.id && ObjectId.isValid(user.id) ? { _id: new ObjectId(user.id) } : { userId: user.userId };

/** Best-effort S3 cleanup of a group image. Never throws. */
const deleteGroupImage = async (url) => {
  if (!url) {return;}
  const key = extractS3Key(url);
  if (!key) {return;}
  const bucket = process.env.AWS_S3_BUCKET_NAME || S3_CONFIG.bucket;
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (e) {
    console.error('Failed to cleanup WhatsApp group image from S3:', key, e);
  }
};

module.exports = {
  validateWhatsappGroup,
  isRouteOwner,
  ownerFilter,
  deleteGroupImage,
  WHATSAPP_INVITE_REGEX,
  MAX_WHATSAPP_GROUPS,
};
