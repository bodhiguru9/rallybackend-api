/**
 * Read-side queries for promo codes, shared by the organiser API (/api/promo-codes) and the admin API.
 * Everything here is read-only. Numbers come from promoRedemptions (the source of truth).
 */
const { ObjectId } = require('mongodb');
const { getDB } = require('../config/database');

/**
 * Name to use in $lookup. $lookup bypasses the sandbox that suffixes collection names in the test environment,
 * so ask the driver for the real name instead of hard-coding it.
 */
const collectionName = (name) => getDB().collection(name).collectionName;

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toObjectId = (id) => {
  if (id instanceof ObjectId) {
    return id;
  }
  try {
    return new ObjectId(String(id));
  } catch (e) {
    return null;
  }
};

/** Find a code by Mongo _id or sequential PRO# id. */
async function findCode(idOrPro, extraFilter = {}) {
  const key = String(idOrPro);
  const filter = /^PRO\d+$/.test(key) ? { promoCodeId: key } : { _id: toObjectId(key) };
  if (!filter._id && !filter.promoCodeId) {
    return null;
  }
  return getDB().collection('promoCodes').findOne({ ...filter, ...extraFilter });
}

/** active | paused | expired | used_up | archived */
function computeState(code, now = new Date()) {
  if (code.archivedAt) {
    return 'archived';
  }
  if (code.validUntil && new Date(code.validUntil) < now) {
    return 'expired';
  }
  if (code.usageLimit !== null && code.usageLimit !== undefined && (code.usedCount || 0) >= code.usageLimit) {
    return 'used_up';
  }
  if (!code.isActive) {
    return 'paused';
  }
  return 'active';
}

/** Can players use this code right now? (not paused, archived, not yet started, or expired) */
function isLive(code, now = new Date()) {
  if (code.archivedAt || !code.isActive) {
    return false;
  }
  if (code.validFrom && new Date(code.validFrom) > now) {
    return false;
  }
  if (code.validUntil && new Date(code.validUntil) < now) {
    return false;
  }
  return true;
}

function toPromoCodeDto(code, now = new Date()) {
  return {
    id: String(code._id),
    promoCodeId: code.promoCodeId,
    code: code.code,
    description: code.description || null,
    discountType: code.discountType,
    discountValue: code.discountValue,
    minPurchaseAmount: code.minPurchaseAmount || 0,
    maxDiscountAmount: code.maxDiscountAmount || null,
    usageLimit: code.usageLimit ?? null,
    usedCount: code.usedCount || 0,
    userUsageLimit: code.userUsageLimit ?? null,
    validFrom: code.validFrom || null,
    validUntil: code.validUntil || null,
    isActive: !!code.isActive,
    state: computeState(code, now),
    fundedBy: code.fundedBy,
    ownerType: code.ownerType,
    sports: code.sports || [],
    appliesTo: code.appliesTo || 'events',
    eventIds: (code.eventIds || []).map(String),
    packageIds: (code.packageIds || []).map(String),
    eligibility: code.eligibility || 'everyone',
    notifyOnCreate: !!code.notifyOnCreate,
    lastNotifiedAt: code.lastNotifiedAt || null,
    createdAt: code.createdAt,
    updatedAt: code.updatedAt,
  };
}

/** Mongo filter for the Active / Past tabs. Paused codes stay in Active (the card has a pause toggle). */
function tabFilter(tab, now = new Date()) {
  const expired = { validUntil: { $ne: null, $lt: now } };
  const usedUp = { $expr: { $and: [{ $ne: [{ $ifNull: ['$usageLimit', null] }, null] }, { $gte: ['$usedCount', '$usageLimit'] }] } };
  if (tab === 'past') {
    return { $or: [{ archivedAt: { $ne: null } }, expired, usedUp] };
  }
  return { $and: [{ archivedAt: null }, { $nor: [expired, usedUp] }] };
}

/** { discounted, collected, redeemed } for one code. collected = paid after discount, excluding VAT. */
async function codeStats(promoCodeId) {
  const [row] = await getDB()
    .collection('promoRedemptions')
    .aggregate([
      { $match: { promoCodeId, status: 'confirmed' } },
      {
        $group: {
          _id: null,
          discounted: { $sum: '$discountAmount' },
          collected: { $sum: '$paidAmount' },
          redeemed: { $sum: 1 },
        },
      },
    ])
    .toArray();
  const round2 = (n) => Math.round(((n || 0) + Number.EPSILON) * 100) / 100;
  return { discounted: round2(row && row.discounted), collected: round2(row && row.collected), redeemed: (row && row.redeemed) || 0 };
}

/** Totals across many codes (organiser header). */
async function summaryForCodeIds(codeIds) {
  if (codeIds.length === 0) {
    return { discountedTotal: 0, redeemedCount: 0 };
  }
  const [row] = await getDB()
    .collection('promoRedemptions')
    .aggregate([
      { $match: { promoCodeId: { $in: codeIds }, status: 'confirmed' } },
      { $group: { _id: null, discounted: { $sum: '$discountAmount' }, redeemed: { $sum: 1 } } },
    ])
    .toArray();
  return {
    discountedTotal: Math.round(((row && row.discounted) || 0) * 100) / 100,
    redeemedCount: (row && row.redeemed) || 0,
  };
}

const joins = () => [
  { $lookup: { from: collectionName('users'), localField: 'userId', foreignField: '_id', as: 'user' } },
  { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
];

/**
 * Purchases grouped per player: { userId, name, photo, phone, email, gender, uses, lastUsedAt }.
 * @param {ObjectId} promoCodeId
 * @param {{search?, gender?, sort?: 'recent'|'uses', page?, perPage?}} opts
 */
async function groupedPurchases(promoCodeId, { search, gender, sort = 'recent', page = 1, perPage = 20 } = {}) {
  const userFilters = [];
  if (search && String(search).trim()) {
    const rx = new RegExp(escapeRegex(String(search).trim().slice(0, 60)), 'i');
    userFilters.push({ $or: [{ 'user.fullName': rx }, { 'user.mobileNumber': rx }, { 'user.email': rx }] });
  }
  if (gender && String(gender).trim()) {
    userFilters.push({ 'user.gender': new RegExp(`^${escapeRegex(String(gender).trim().slice(0, 20))}$`, 'i') });
  }

  const sortStage = sort === 'uses' ? { uses: -1, lastUsedAt: -1 } : { lastUsedAt: -1 };
  const skip = (Math.max(1, page) - 1) * perPage;

  const pipeline = [
    { $match: { promoCodeId, status: 'confirmed' } },
    { $group: { _id: '$userId', uses: { $sum: 1 }, lastUsedAt: { $max: '$confirmedAt' } } },
    { $lookup: { from: collectionName('users'), localField: '_id', foreignField: '_id', as: 'user' } },
    { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
    ...(userFilters.length ? [{ $match: { $and: userFilters } }] : []),
    { $sort: sortStage },
    {
      $facet: {
        rows: [{ $skip: skip }, { $limit: perPage }],
        total: [{ $count: 'n' }],
      },
    },
  ];

  const [result] = await getDB().collection('promoRedemptions').aggregate(pipeline).toArray();
  const rows = (result.rows || []).map((r) => ({
    userId: String(r._id),
    name: (r.user && (r.user.fullName || r.user.communityName)) || null,
    photo: (r.user && r.user.profilePic) || null,
    phone: (r.user && r.user.mobileNumber) || null,
    email: (r.user && r.user.email) || null,
    gender: (r.user && r.user.gender) || null,
    uses: r.uses,
    lastUsedAt: r.lastUsedAt,
  }));
  const total = (result.total[0] && result.total[0].n) || 0;
  return { rows, total };
}

/**
 * One row per redemption with human-readable joins (player name, sequential booking id, event E-number),
 * for CSV export and the admin feed. `match` is a promoRedemptions filter.
 */
async function redemptionRows(match, { sort = { createdAt: -1 }, skip = 0, limit = 5000 } = {}) {
  const pipeline = [
    { $match: match },
    { $sort: sort },
    { $skip: skip },
    { $limit: limit },
    ...joins(),
    { $lookup: { from: collectionName('bookings'), localField: 'bookingId', foreignField: '_id', as: 'booking' } },
    { $unwind: { path: '$booking', preserveNullAndEmptyArrays: true } },
    { $lookup: { from: collectionName('events'), localField: 'eventId', foreignField: '_id', as: 'event' } },
    { $unwind: { path: '$event', preserveNullAndEmptyArrays: true } },
    { $lookup: { from: collectionName('payments'), localField: 'paymentId', foreignField: '_id', as: 'payment' } },
    { $unwind: { path: '$payment', preserveNullAndEmptyArrays: true } },
  ];
  const docs = await getDB().collection('promoRedemptions').aggregate(pipeline).toArray();
  return docs.map((d) => ({
    redemptionId: d.redemptionId,
    code: d.codeSnapshot,
    fundedBy: d.fundedBy,
    status: d.status,
    userId: d.userId ? String(d.userId) : null,
    playerName: (d.user && (d.user.fullName || d.user.communityName)) || null,
    playerPhone: (d.user && d.user.mobileNumber) || null,
    playerEmail: (d.user && d.user.email) || null,
    playerGender: (d.user && d.user.gender) || null,
    organiserId: d.organiserId ? String(d.organiserId) : null,
    targetType: d.targetType,
    eventId: d.eventId ? String(d.eventId) : null,
    eventNumber: (d.event && d.event.eventId) || d.parentEventId || null,
    eventName: (d.event && d.event.eventName) || null,
    occurrenceStart: d.occurrenceStart || null,
    packageId: d.packageId ? String(d.packageId) : null,
    bookingId: d.bookingId ? String(d.bookingId) : null,
    bookingNumber: (d.booking && d.booking.bookingId) || null,
    paymentId: d.paymentId ? String(d.paymentId) : null,
    paymentNumber: (d.payment && d.payment.paymentId) || null,
    stripePaymentIntentId: d.stripePaymentIntentId && !String(d.stripePaymentIntentId).startsWith('free_') ? d.stripePaymentIntentId : null,
    originalAmount: d.originalAmount,
    discountAmount: d.discountAmount,
    paidAmount: d.paidAmount,
    vatAmount: d.vatAmount,
    rallyDueAmount: d.rallyDueAmount || 0,
    reservedAt: d.reservedAt || null,
    confirmedAt: d.confirmedAt || null,
    releasedAt: d.releasedAt || null,
    updatedAt: d.updatedAt || null,
  }));
}

const round2 = (n) => Math.round(((n || 0) + Number.EPSILON) * 100) / 100;

/**
 * One player's history with one code, for the organiser's "Player details" screen.
 * Confirmed redemptions only (the same rule as the stats), and only this organiser's events and codes.
 * Exposes name and photo only: no phone, email or gender (the Purchases list already carries those).
 * Returns null when the player has no confirmed use of the code.
 */
async function playerDetails(promoCode, userId, now = new Date()) {
  const db = getDB();
  const playerId = toObjectId(userId);
  if (!playerId) {
    return null;
  }
  const organiserId = promoCode.ownerId;

  const redemptions = await db
    .collection('promoRedemptions')
    .find({ promoCodeId: promoCode._id, userId: playerId, status: 'confirmed' })
    .sort({ confirmedAt: -1 })
    .toArray();
  if (redemptions.length === 0) {
    return null;
  }

  const user = await db.collection('users').findOne({ _id: playerId }, { projection: { fullName: 1, communityName: 1, profilePic: 1 } });

  // Everything this player has done with this organiser (not just with this code)
  const organiserEvents = await db.collection('events').find({ $or: [{ creatorId: organiserId }, { creatorId: String(organiserId) }] }, { projection: { _id: 1 } }).toArray();
  const organiserEventIds = organiserEvents.map((e) => e._id);
  const [bookedCount, [spent]] = await Promise.all([
    db.collection('bookings').countDocuments({ userId: playerId, eventId: { $in: [...organiserEventIds, ...organiserEventIds.map(String)] }, status: 'booked' }),
    db
      .collection('payments')
      .aggregate([
        { $match: { userId: playerId, eventId: { $in: [...organiserEventIds, ...organiserEventIds.map(String)] }, status: 'success' } },
        { $group: { _id: null, total: { $sum: { $subtract: [{ $ifNull: ['$finalAmount', 0] }, { $ifNull: ['$vatAmount', 0] }] } } } },
      ])
      .toArray(),
  ]);

  // The event behind each redemption, with who else is going
  // Package uses have no event: they count in uses and saved, but get no event card
  const eventRedemptions = redemptions.filter((r) => r.eventId);
  const eventIds = [...new Set(eventRedemptions.map((r) => String(r.eventId)))].map((id) => new ObjectId(id));
  const events = await db.collection('events').find({ _id: { $in: eventIds } }).toArray();
  const eventById = new Map(events.map((e) => [String(e._id), e]));
  const attendeeBookings = await db
    .collection('bookings')
    .aggregate([
      { $match: { eventId: { $in: [...eventIds, ...eventIds.map(String)] }, status: 'booked' } },
      { $lookup: { from: collectionName('users'), localField: 'userId', foreignField: '_id', as: 'u' } },
      { $unwind: { path: '$u', preserveNullAndEmptyArrays: true } },
      { $project: { eventId: 1, occurrenceStart: 1, photo: '$u.profilePic' } },
    ])
    .toArray();

  const eventsWithCode = eventRedemptions.map((r) => {
    const event = eventById.get(String(r.eventId)) || {};
    const startKey = r.occurrenceStart ? new Date(r.occurrenceStart).getTime() : null;
    const going = attendeeBookings.filter(
      (b) => String(b.eventId) === String(r.eventId) && (startKey === null || !b.occurrenceStart || new Date(b.occurrenceStart).getTime() === startKey)
    );
    const start = r.occurrenceStart || event.eventDateTime || null;
    const end = event.eventEndDateTime || null;
    const over = new Date(end || start || now).getTime() < now.getTime();
    const totalSpots = event.eventMaxGuest || 0;
    return {
      redemptionId: r.redemptionId,
      eventId: event.eventId || r.parentEventId || null,
      eventObjectId: String(r.eventId),
      title: event.eventName || null,
      image: (event.eventImages && event.eventImages[0]) || null,
      sports: event.eventSports || [],
      eventType: event.eventType || null,
      start,
      end,
      location: event.eventLocation || null,
      attendees: { count: going.length, totalSpots, photos: going.map((b) => b.photo).filter(Boolean).slice(0, 5) },
      isFull: totalSpots > 0 && going.length >= totalSpots,
      originalAmount: round2(r.originalAmount),
      discountAmount: round2(r.discountAmount),
      paidAmount: round2((r.originalAmount || 0) - (r.discountAmount || 0)),
      appliedAt: r.confirmedAt || r.createdAt,
      status: over ? 'attended' : 'upcoming',
    };
  });

  // Other codes of this organiser the player has used, most recent first
  const [other] = await db
    .collection('promoRedemptions')
    .find({ userId: playerId, organiserId, status: 'confirmed', promoCodeId: { $ne: promoCode._id } })
    .sort({ confirmedAt: -1 })
    .limit(1)
    .toArray();
  let alsoUsed = null;
  if (other) {
    const otherEvent = other.eventId ? await db.collection('events').findOne({ _id: other.eventId }, { projection: { eventName: 1 } }) : null;
    alsoUsed = { code: other.codeSnapshot, eventName: (otherEvent && otherEvent.eventName) || null, date: other.occurrenceStart || other.confirmedAt || null };
  }

  return {
    player: {
      userId: String(playerId),
      name: (user && (user.fullName || user.communityName)) || null,
      photo: (user && user.profilePic) || null,
      bookedEvents: bookedCount,
      totalSpent: round2(spent && spent.total),
    },
    code: {
      code: promoCode.code,
      saved: round2(redemptions.reduce((sum, r) => sum + (r.discountAmount || 0), 0)),
      uses: redemptions.length,
      userUsageLimit: promoCode.userUsageLimit === undefined ? null : promoCode.userUsageLimit,
    },
    events: eventsWithCode,
    alsoUsed,
  };
}

module.exports = {
  findCode,
  computeState,
  isLive,
  toPromoCodeDto,
  tabFilter,
  codeStats,
  summaryForCodeIds,
  groupedPurchases,
  playerDetails,
  redemptionRows,
  escapeRegex,
  toObjectId,
};
