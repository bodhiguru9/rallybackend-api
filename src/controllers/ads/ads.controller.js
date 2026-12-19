const { Ad, COUNTERS } = require('../../models/Ad');
const { toPublicAd } = require('../../utils/ads');

// Best-effort, per-process throttle so one client cannot run the counters up in a loop.
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 30;
const hits = new Map();

const isThrottled = (key, now = Date.now()) => {
  if (hits.size > 10000) {hits.clear();}
  const entry = hits.get(key);
  if (!entry || now - entry.start >= WINDOW_MS) {
    hits.set(key, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_PER_WINDOW;
};

/**
 * The caller's address. Behind the load balancer req.ip is the balancer itself, which would put every
 * player in one bucket; the balancer appends the real address as the last X-Forwarded-For entry.
 */
const clientAddress = (req) => {
  const forwarded = req.headers['x-forwarded-for'];
  const last = typeof forwarded === 'string' ? forwarded.split(',').pop().trim() : '';
  return last || req.ip;
};

/**
 * @desc    Ads to show right now (active and inside their date window)
 * @route   GET /api/ads?placement=featured
 * @access  Public
 */
const getLiveAds = async (req, res, next) => {
  try {
    const placement = req.query.placement || 'featured';
    if (placement !== 'featured') {
      return res.status(400).json({ success: false, error: 'Unknown placement' });
    }
    const ads = await Ad.findLive();
    return res.status(200).json({ success: true, data: { ads: ads.map(toPublicAd) } });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Count an impression, full-screen open or link click
 * @route   POST /api/ads/:id/events   body: { type: 'impression' | 'open' | 'click' }
 * @access  Public
 */
const trackAdEvent = async (req, res, next) => {
  try {
    const type = req.body?.type;
    if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(COUNTERS, type)) {
      return res.status(400).json({ success: false, error: 'type must be impression, open or click' });
    }
    if (isThrottled(`${clientAddress(req)}|${req.params.id}|${type}`)) {
      return res.status(429).json({ success: false, error: 'Too many requests' });
    }
    const counted = await Ad.count(req.params.id, type);
    return res.status(200).json({ success: true, data: { counted } });
  } catch (error) {
    next(error);
  }
};

module.exports = { getLiveAds, trackAdEvent };
