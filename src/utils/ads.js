/**
 * Validation and serialisation for featured ads.
 */
const DUBAI_OFFSET = '+04:00'; // Asia/Dubai has no daylight saving time
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const TEXT_FIELDS = {
  name: { max: 100, required: true },
  advertiser: { max: 100 },
  headline: { max: 80 },
  subtitle: { max: 160 },
  cardButtonLabel: { max: 30 },
  fullButtonLabel: { max: 30 },
};
const URL_FIELDS = {
  cardImage: { required: true },
  fullImage: {},
  link: {},
};
const DEFAULTS = {
  advertiser: null,
  headline: null,
  subtitle: null,
  fullImage: null,
  link: null,
  cardButtonLabel: 'Claim Offer',
  fullButtonLabel: 'Buy Now',
  position: 2,
  isActive: true,
};
const MAX_POSITION = 50;

const isHttpsUrl = (value) => {
  if (value.length > 2000 || /\s/.test(value)) {return false;}
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch (e) {
    return false;
  }
};

/**
 * Parse a start or expiry value. A bare date (YYYY-MM-DD) is read in Dubai time: the start of that day
 * for a start date, the end of that day for an expiry. Anything else must be a full ISO timestamp.
 */
const parseBoundary = (value, edge) => {
  if (typeof value !== 'string' || !value.trim()) {return null;}
  const raw = value.trim();
  const iso = DATE_ONLY_REGEX.test(raw)
    ? `${raw}T${edge === 'end' ? '23:59:59.999' : '00:00:00.000'}${DUBAI_OFFSET}`
    : raw;
  const date = new Date(iso);
  return isNaN(date.getTime()) ? null : date;
};

/**
 * Validate and normalise an ad payload.
 * @param {object} body
 * @param {{existing?: object}} [opts] pass the stored ad for a partial update
 * @returns {{ error?: string, value?: object }}
 */
const validateAd = (body = {}, { existing = null } = {}) => {
  const isUpdate = !!existing;
  const value = isUpdate ? {} : { ...DEFAULTS };

  for (const [field, rule] of Object.entries(TEXT_FIELDS)) {
    if (body[field] === undefined && !(rule.required && !isUpdate)) {continue;}
    const raw = body[field];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {return { error: `${field} must be text` };}
    const text = (raw || '').trim();
    if (!text) {
      if (rule.required) {return { error: `${field} is required` };}
      value[field] = DEFAULTS[field];
    } else if (text.length > rule.max) {
      return { error: `${field} must be at most ${rule.max} characters` };
    } else {
      value[field] = text;
    }
  }

  for (const [field, rule] of Object.entries(URL_FIELDS)) {
    if (body[field] === undefined && !(rule.required && !isUpdate)) {continue;}
    const raw = body[field];
    if (raw === undefined || raw === null || raw === '') {
      if (rule.required) {return { error: `${field} is required` };}
      value[field] = null;
    } else if (typeof raw === 'string' && isHttpsUrl(raw.trim())) {
      value[field] = raw.trim();
    } else {
      return { error: `${field} must be an https:// address` };
    }
  }

  if (body.position !== undefined) {
    const position = Number(body.position);
    if (!Number.isInteger(position) || position < 1 || position > MAX_POSITION) {
      return { error: `position must be a whole number from 1 to ${MAX_POSITION}` };
    }
    value.position = position;
  }

  if (body.isActive !== undefined) {
    if (typeof body.isActive !== 'boolean') {return { error: 'isActive must be true or false' };}
    value.isActive = body.isActive;
  }

  if (body.startAt !== undefined && body.startAt !== null && body.startAt !== '') {
    value.startAt = parseBoundary(body.startAt, 'start');
    if (!value.startAt) {return { error: 'startAt is not a valid date' };}
  } else if (!isUpdate) {
    value.startAt = new Date();
  }

  if (body.endAt !== undefined || !isUpdate) {
    value.endAt = parseBoundary(body.endAt, 'end');
    if (!value.endAt) {return { error: 'endAt (the expiry date) is required' };}
  }

  const startAt = value.startAt || existing?.startAt;
  const endAt = value.endAt || existing?.endAt;
  if (endAt <= startAt) {return { error: 'The expiry date must be after the start date' };}

  return { value };
};

const getStatus = (ad, now = new Date()) => {
  if (ad.archivedAt) {return 'archived';}
  if (ad.endAt <= now) {return 'expired';}
  if (!ad.isActive) {return 'paused';}
  if (ad.startAt > now) {return 'scheduled';}
  return 'live';
};

/** Everything, for the admin panel. */
const toAdminAd = (ad) => ({
  id: ad._id.toString(),
  name: ad.name,
  advertiser: ad.advertiser ?? null,
  headline: ad.headline ?? null,
  subtitle: ad.subtitle ?? null,
  cardImage: ad.cardImage,
  fullImage: ad.fullImage ?? null,
  link: ad.link ?? null,
  cardButtonLabel: ad.cardButtonLabel,
  fullButtonLabel: ad.fullButtonLabel,
  position: ad.position,
  isActive: ad.isActive,
  status: getStatus(ad),
  startAt: ad.startAt,
  endAt: ad.endAt,
  impressions: ad.impressions || 0,
  opens: ad.opens || 0,
  linkClicks: ad.linkClicks || 0,
  createdBy: ad.createdBy ?? null,
  createdAt: ad.createdAt,
  updatedAt: ad.updatedAt,
});

/** Only what the app needs to draw the ad. No counters, internal name or admin email. */
const toPublicAd = (ad) => ({
  id: ad._id.toString(),
  headline: ad.headline ?? null,
  subtitle: ad.subtitle ?? null,
  cardImage: ad.cardImage,
  fullImage: ad.fullImage ?? null,
  link: ad.link ?? null,
  cardButtonLabel: ad.cardButtonLabel,
  fullButtonLabel: ad.fullButtonLabel,
  position: ad.position,
});

module.exports = { validateAd, getStatus, toAdminAd, toPublicAd, parseBoundary };
