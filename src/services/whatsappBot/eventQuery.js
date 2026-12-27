/**
 * Read-only event lookups for the WhatsApp bot.
 *
 * The bot is public (anyone can message the number), so this module is deliberately strict
 * about what it can return:
 *   - never private events, drafts, cancelled or finished events
 *   - never the organiser's email, participant names or anything else personal
 * Only the fields in PROJECTION are ever read from the database.
 */
const { ObjectId } = require('mongodb');
const { getDB } = require('../../config/database');
const { buildOccurrenceMap, batchParticipantCounts } = require('../../utils/batchEventData');
const { inTimeBand, dubaiHour } = require('./dubaiTime');
const { validCoord, haversineKm } = require('./geo');

// eventCreatorName is the organiser's public display name. The creator's email is never selected.
const PROJECTION = {
  eventId: 1,
  eventName: 1,
  eventCreatorName: 1,
  eventLatitude: 1,
  eventLongitude: 1,
  // Looked up from the location text by scripts/backfill-event-coordinates.js; the app never reads these
  geoLatitude: 1,
  geoLongitude: 1,
  eventSports: 1,
  eventDateTime: 1,
  eventLocation: 1,
  eventPricePerGuest: 1,
  eventPriceMax: 1,
  gameJoinPrice: 1,
  eventMaxGuest: 1,
  eventApprovalReq: 1,
  eventApprovalRequired: 1,
  eventRegistrationEndTime: 1,
  eventFrequency: 1,
};

// Safety cap on how many candidate events one search looks at.
const MAX_CANDIDATES = 400;

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Same rule as the rest of the app: IsPrivateEvent decides, and old documents that don't have
 * the field are private when `visibility` is 'private'.
 */
const publicFilter = () => ({
  $nor: [
    { IsPrivateEvent: { $in: [true, 'true'] } },
    { IsPrivateEvent: { $exists: false }, visibility: 'private' },
  ],
  eventStatus: { $nin: ['draft', 'cancelled', 'completed', 'past'] },
});

/**
 * eventDateTime is a Date on current documents but some legacy ones hold an ISO string
 * (the rest of the codebase queries both), so match either representation.
 */
function dateRangeFilter(start, end) {
  const range = (a, b) => {
    const cond = { $gte: a };
    if (b) cond.$lt = b;
    return cond;
  };
  return {
    $or: [
      { eventDateTime: range(start, end) },
      { eventDateTime: range(start.toISOString(), end ? end.toISOString() : null) },
    ],
  };
}

const startsAt = (doc) => new Date(doc.eventDateTime);

/** Price one guest pays before VAT: same precedence as pricing.service. */
function unitPrice(doc) {
  const raw = doc.gameJoinPrice ?? doc.eventPricePerGuest ?? 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** price = { gt?, gte?, lte? } | null. Free is { lte: 0 }. */
function matchesPrice(price, p) {
  if (!price) return true;
  if (price.gt !== undefined && !(p > price.gt)) return false;
  if (price.gte !== undefined && !(p >= price.gte)) return false;
  if (price.lte !== undefined && !(p <= price.lte)) return false;
  return true;
}

const titleCase = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * Sports that have at least one bookable upcoming public event, most popular first.
 * The bot only offers these, so it never suggests a sport with nothing on.
 * @returns {Promise<Array<{key: string, name: string, count: number}>>}
 */
async function getAvailableSports(now = new Date(), endExclusive = null) {
  const db = getDB();
  const rows = await db
    .collection('events')
    .aggregate([
      { $match: { ...publicFilter(), ...dateRangeFilter(now, endExclusive) } },
      { $unwind: '$eventSports' },
      { $match: { eventSports: { $type: 'string' } } },
      { $group: { _id: { $toLower: { $trim: { input: '$eventSports' } } }, count: { $sum: 1 } } },
      { $match: { _id: { $ne: '' } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 30 },
    ])
    .toArray();
  return rows.map((r) => ({ key: r._id, name: titleCase(r._id), count: r.count }));
}

/**
 * Organisers with upcoming public events, most sessions first. Grouped by the creator's id (display
 * names are not unique and can change); the name shown is the one on their soonest event.
 * @returns {Promise<Array<{id: string, name: string, count: number, place: string|null}>>}
 */
async function getOrganisers({ now = new Date(), sportKey = null, range, limit = 10 }) {
  const start = range.start > now ? range.start : now;
  const match = {
    ...publicFilter(),
    ...dateRangeFilter(start, range.end),
    creatorId: { $type: 'objectId' },
    eventCreatorName: { $type: 'string' },
  };
  if (sportKey) match.eventSports = { $regex: `^\\s*${escapeRegex(sportKey)}\\s*$`, $options: 'i' };

  const rows = await getDB()
    .collection('events')
    .aggregate([
      { $match: match },
      { $sort: { eventDateTime: 1 } },
      {
        $group: {
          _id: '$creatorId',
          name: { $first: { $trim: { input: '$eventCreatorName' } } },
          place: { $first: '$eventLocation' },
          count: { $sum: 1 },
        },
      },
      { $match: { name: { $ne: '' } } },
      { $sort: { count: -1, name: 1 } },
      { $limit: limit },
    ])
    .toArray();
  return rows.map((r) => ({ id: r._id.toString(), name: r.name, count: r.count, place: typeof r.place === 'string' ? r.place : null }));
}

/**
 * Find upcoming public events.
 * @param {object} q
 * @param {Date}   q.now
 * @param {string|null} q.sportKey   lower-case sport or null for any
 * @param {{start: Date, end: Date}} q.range
 * @param {string} q.band            'morning' | 'afternoon' | 'evening' | 'any'
 * @param {object|null} q.price      { gt?, lte? } or null for any
 * @param {number} q.offset
 * @param {number} q.limit
 * @param {string|null} q.organiser     organiser display name (exact, case-insensitive)
 * @param {string|null} q.organiserId   organiser (creator) id; wins over `organiser`
 * @param {string[]|null} q.areaTerms   the location text must contain one of these (case-insensitive)
 * @param {number|null} q.afterHour     only events starting at or after this Dubai hour (0-23)
 * @param {{lat: number, lng: number}|null} q.origin   when given, nearest first (events without
 *                                      coordinates go last, soonest first)
 * @returns {Promise<{total: number, capped: boolean, anyCoords: boolean, events: object[]}>}
 */
async function searchEvents({
  now = new Date(),
  sportKey = null,
  range,
  band = 'any',
  price = null,
  offset = 0,
  limit = 5,
  organiser = null,
  organiserId = null,
  areaTerms = null,
  afterHour = null,
  origin = null,
}) {
  const db = getDB();
  const start = range.start > now ? range.start : now;
  // An id that is not a real ObjectId matches nothing (never throws on a hand-made payload)
  if (organiserId && !/^[a-f0-9]{24}$/i.test(String(organiserId))) {
    return { total: 0, capped: false, anyCoords: false, events: [] };
  }

  const query = { ...publicFilter(), ...dateRangeFilter(start, range.end) };
  if (sportKey) {
    query.eventSports = { $regex: `^\\s*${escapeRegex(sportKey)}\\s*$`, $options: 'i' };
  }
  if (organiserId) {
    query.creatorId = { $in: [new ObjectId(String(organiserId)), String(organiserId)] };
  } else if (organiser) {
    query.eventCreatorName = { $regex: `^\\s*${escapeRegex(organiser)}\\s*$`, $options: 'i' };
  }
  if (areaTerms && areaTerms.length > 0) {
    query.eventLocation = { $regex: areaTerms.map(escapeRegex).join('|'), $options: 'i' };
  }

  // Sort BEFORE the cap so a broad search keeps the earliest events, not an arbitrary 400.
  // (Legacy ISO-string dates sort apart from Date values in BSON; we re-sort in memory below.)
  const docs = await db
    .collection('events')
    .find(query)
    .project(PROJECTION)
    .sort({ eventDateTime: 1 })
    .limit(MAX_CANDIDATES)
    .toArray();
  const capped = docs.length >= MAX_CANDIDATES;

  // The position the organiser picked in the app wins; otherwise the one looked up from the address text
  const coordsOf = (d) => validCoord(d.eventLatitude, d.eventLongitude) || validCoord(d.geoLatitude, d.geoLongitude);

  let matching = docs
    .filter((d) => !Number.isNaN(startsAt(d).getTime()))
    .filter((d) => inTimeBand(startsAt(d), band))
    .filter((d) => afterHour === null || dubaiHour(startsAt(d)) >= afterHour)
    .filter((d) => matchesPrice(price, unitPrice(d)))
    .sort((a, b) => startsAt(a) - startsAt(b));

  const anyCoords = matching.some((d) => coordsOf(d));
  const kmById = new Map();
  if (origin) {
    for (const d of matching) {
      const c = coordsOf(d);
      if (c) kmById.set(d._id.toString(), haversineKm(origin, c));
    }
    const km = (d) => (kmById.has(d._id.toString()) ? kmById.get(d._id.toString()) : Infinity);
    // Array.prototype.sort is stable, so equal distances (and all the no-coordinate events) stay soonest-first.
    matching = matching.sort((a, b) => km(a) - km(b));
  }

  const page = matching.slice(offset, offset + limit);
  if (page.length === 0) return { total: matching.length, capped, anyCoords, events: [] };

  const counts = await batchParticipantCounts(page.map((d) => d._id), buildOccurrenceMap(page));
  // Same host the app's share button uses (ENV.RALLY_WEB_BASE_URL) and the backend's /event/:id page lives on.
  // Deliberately not APP_BASE_URL: production sets that to rallysports.ae for other features, and the app only
  // claims deep links on backend2.rallysports.ae.
  const baseUrl = (process.env.WHATSAPP_EVENT_LINK_BASE || process.env.RALLY_WEB_BASE_URL || 'https://backend2.rallysports.ae').replace(/\/+$/, '');

  const events = page.map((d) => {
    const max = Number(d.eventMaxGuest);
    const hasCap = Number.isFinite(max) && max > 0;
    const booked = counts.get(d._id.toString()) || 0;
    const regEnd = d.eventRegistrationEndTime ? new Date(d.eventRegistrationEndTime) : null;
    return {
      eventId: d.eventId,
      name: d.eventName || 'Event',
      organiser: typeof d.eventCreatorName === 'string' ? d.eventCreatorName.trim() || null : null,
      sports: (d.eventSports || []).filter((s) => typeof s === 'string').map((s) => titleCase(s.trim())),
      startsAt: startsAt(d),
      km: kmById.has(d._id.toString()) ? kmById.get(d._id.toString()) : null,
      location: d.eventLocation || null,
      price: unitPrice(d),
      // tiered event: the highest tier price too (price above is the lowest, eventPricePerGuest)
      priceMax: d.eventPriceMax > unitPrice(d) ? d.eventPriceMax : null,
      spotsLeft: hasCap ? Math.max(0, max - booked) : null,
      full: hasCap && booked >= max,
      needsApproval: d.eventApprovalRequired === true || d.eventApprovalReq === true,
      registrationClosed: !!regEnd && !Number.isNaN(regEnd.getTime()) && regEnd < now,
      url: d.eventId ? `${baseUrl}/event/${d.eventId}` : null,
    };
  });

  return { total: matching.length, capped, anyCoords, events };
}

module.exports = {
  getAvailableSports,
  getOrganisers,
  searchEvents,
  // exported for tests
  unitPrice,
  matchesPrice,
  dateRangeFilter,
  publicFilter,
};
