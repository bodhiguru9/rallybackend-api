const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { s3Client, S3_CONFIG } = require('../config/s3');
const { isOwnedSnapUrl, extractS3Key } = require('./snapUrl');
const { isRouteOwner, ownerFilter } = require('./whatsappGroup');

const INSTAGRAM_HANDLE_REGEX = /^[A-Za-z0-9._]{1,30}$/;
const MAX_SPONSOR_TITLE_LENGTH = 80;
const MAX_SPONSOR_DESCRIPTION_LENGTH = 200;
const MAX_SPONSOR_LINK_LENGTH = 500;
const MAX_SPONSORS = 5; // Matches the Figma copy "You can add up to 5 Sponsors"

const isValidSponsorLink = (link) => {
  if (link.length > MAX_SPONSOR_LINK_LENGTH || /\s/.test(link)) {return false;}
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && url.hostname.includes('.') && !url.username && !url.password;
  } catch (e) {
    return false;
  }
};

/**
 * Validate and normalise a sponsor payload.
 * - title: required
 * - instagram: optional handle (a leading "@" is accepted and stripped); '' / null clears it
 * - description: optional; '' / null clears it
 * - link: optional https:// URL opened when a player taps the sponsor; '' / null clears it
 * - image: optional S3 URL owned by the user (from POST /api/upload/snaps); '' / null clears it
 * @param {object} body
 * @param {{partial?: boolean, user?: {userId?: any, id?: any}}} [opts] partial=true allows omitting fields (PATCH)
 * @returns {{ error?: string, value?: object }}
 */
const validateSponsor = (body = {}, { partial = false, user } = {}) => {
  const value = {};

  if (body.title !== undefined || !partial) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {return { error: 'Sponsor title is required' };}
    if (title.length > MAX_SPONSOR_TITLE_LENGTH) {
      return { error: `Sponsor title must be at most ${MAX_SPONSOR_TITLE_LENGTH} characters` };
    }
    value.title = title;
  }

  if (body.instagram !== undefined) {
    if (body.instagram === null || body.instagram === '') {
      value.instagram = null;
    } else if (typeof body.instagram === 'string') {
      const handle = body.instagram.trim().replace(/^@/, '');
      if (!INSTAGRAM_HANDLE_REGEX.test(handle)) {
        return { error: 'Instagram handle is invalid' };
      }
      value.instagram = handle;
    } else {
      return { error: 'Instagram handle is invalid' };
    }
  }

  if (body.description !== undefined) {
    if (body.description === null || body.description === '') {
      value.description = null;
    } else if (typeof body.description === 'string') {
      const description = body.description.trim();
      if (description.length > MAX_SPONSOR_DESCRIPTION_LENGTH) {
        return { error: `Description must be at most ${MAX_SPONSOR_DESCRIPTION_LENGTH} characters` };
      }
      value.description = description || null;
    } else {
      return { error: 'Description is invalid' };
    }
  }

  if (body.link !== undefined) {
    if (body.link === null || body.link === '') {
      value.link = null;
    } else if (typeof body.link === 'string' && isValidSponsorLink(body.link.trim())) {
      value.link = body.link.trim();
    } else {
      return { error: 'Link must be a valid https:// address' };
    }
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

/** Best-effort S3 cleanup of a sponsor image. Never throws. */
const deleteSponsorImage = async (url) => {
  if (!url) {return;}
  const key = extractS3Key(url);
  if (!key) {return;}
  const bucket = process.env.AWS_S3_BUCKET_NAME || S3_CONFIG.bucket;
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (e) {
    console.error('Failed to cleanup sponsor image from S3:', key, e);
  }
};

module.exports = {
  validateSponsor,
  deleteSponsorImage,
  isRouteOwner,
  ownerFilter,
  MAX_SPONSORS,
};
