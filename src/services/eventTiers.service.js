/**
 * Price tiers on event create / update: the rules that need the database (see multiple-price-tiers-plan.md).
 *
 * The pure validation lives in utils/pricingTiers.js; this adds what depends on bookings:
 *  - tiers can be switched on, or all removed, only while the event has NO bookings (none confirmed, none
 *    pending, nobody on the waitlist), so every seat of a tiered event belongs to a tier from the start;
 *  - a tier that has bookings can't be deleted, only closed;
 *  - spots can't go below what a tier has sold.
 */
const { ObjectId } = require('mongodb');
const { getDB } = require('../config/database');
const pricingTiers = require('../utils/pricingTiers');
const PricingTierTemplate = require('../models/PricingTierTemplate');

/** Error with a stable code the app maps to a message. Answered as a 400 by the controllers. */
class EventTiersError extends Error {
  constructor(code, message, errors = null) {
    super(message);
    this.name = 'EventTiersError';
    this.code = code;
    this.statusCode = 400;
    this.errors = errors || [message];
  }
}

/** True when anyone holds, or is trying to get, a seat in this event. */
async function eventHasBookings(event) {
  const db = getDB();
  const idStrings = [event._id, String(event._id)];
  const [join, booking, waiting] = await Promise.all([
    db.collection('eventJoins').findOne({ eventId: { $in: idStrings } }, { projection: { _id: 1 } }),
    db.collection('bookings').findOne(
      { eventId: { $in: idStrings }, status: { $in: ['pending', 'booked'] } },
      { projection: { _id: 1 } }
    ),
    db.collection('waitlist').findOne({ eventId: { $in: idStrings } }, { projection: { _id: 1 } }),
  ]);
  return !!(join || booking || waiting);
}

/** Seats sold per tier across all the event's dates, counted from the joins (the truth, not the counters). */
async function soldByTier(event) {
  const db = getDB();
  const rows = await db.collection('eventJoins').aggregate([
    { $match: { eventId: { $in: [event._id, String(event._id)] } } },
    { $project: { t: { $objectToArray: { $ifNull: ['$tierSeats', {}] } } } },
    { $unwind: '$t' },
    { $group: { _id: '$t.k', n: { $sum: '$t.v' } } },
  ]).toArray();
  const sold = {};
  rows.forEach((r) => { sold[r._id] = r.n; });
  return sold;
}

/**
 * Is a tiered event full? True when no tier can be bought any more (sold out, ended or closed). One read of the
 * seat counter. Used where the event's total count would say "spots left" although nothing can be booked.
 */
async function isTieredEventFull(event, occurrenceStart = null) {
  const EventJoin = require('../models/EventJoin');
  const occupancy = await EventJoin.getOccupancy(event._id, occurrenceStart || event.eventDateTime || null);
  const capacity = Number(event.eventMaxGuest) || 0;
  const totalLeft = Math.max(0, capacity - (Number(occupancy && occupancy.reserved) || 0));
  return pricingTiers.tieredAvailability(pricingTiers.buildPublicTiers(event, occupancy), totalLeft).isFull;
}

/** A new tiered event gets its seat counter right away, so the event page always finds one. */
async function seedOccupancy(event) {
  if (!pricingTiers.hasTiers(event)) return;
  try {
    const EventJoin = require('../models/EventJoin');
    await EventJoin.rebuildOccupancy(event._id, event.eventDateTime || null);
  } catch (err) {
    console.error('[price-tiers] could not create the seat counter:', err.message);
  }
}

function parseOrThrow(rawTiers) {
  const parsed = pricingTiers.parseTiersInput(rawTiers);
  if (parsed === null) {
    throw new EventTiersError('INVALID_TIERS', 'pricingTiers must be a JSON list of price tiers');
  }
  return parsed;
}

/**
 * New event: validate the tiers and return the event fields they decide.
 * @returns {Object} fields to merge into the event data ({} when no tiers were sent)
 */
function prepareTiersForCreate(rawTiers, eventStart) {
  const parsed = parseOrThrow(rawTiers);
  if (parsed === undefined || parsed.length === 0) return {};
  const { tiers, errors } = pricingTiers.normalizeTiers(parsed, { eventStart });
  if (errors.length > 0) throw new EventTiersError('INVALID_TIERS', errors[0], errors);
  return { pricingTiers: tiers, ...pricingTiers.deriveEventTierFields(tiers) };
}

/**
 * Edit an event. `rawTiers` is what the app sent (undefined = tiers not touched).
 * For a tiered event the capacity and the price are always derived, so those fields in the request are dropped.
 * @param {Object} event   the stored event
 * @param {Object} updateData the update being built (modified in place)
 * @param {*} rawTiers
 */
async function applyTiersToUpdate(event, updateData, rawTiers) {
  const wasTiered = pricingTiers.hasTiers(event);
  const parsed = parseOrThrow(rawTiers);

  if (parsed === undefined) {
    if (wasTiered) {
      // capacity and price follow the tiers: ignore whatever the request says about them
      delete updateData.eventMaxGuest;
      delete updateData.eventPricePerGuest;
    }
    return;
  }

  const sold = wasTiered ? await soldByTier(event) : {};
  const eventStart = updateData.eventDateTime || event.eventDateTime || null;
  const { tiers, errors, removedTierIds } = pricingTiers.normalizeTiers(parsed, {
    existingTiers: event.pricingTiers || [],
    soldByTier: sold,
    eventStart,
  });
  if (errors.length > 0) throw new EventTiersError('INVALID_TIERS', errors[0], errors);

  const nowTiered = tiers.length > 0;
  if (wasTiered !== nowTiered && (await eventHasBookings(event))) {
    throw new EventTiersError(
      'TIERS_LOCKED',
      wasTiered
        ? 'This event already has bookings, so its price tiers can not be removed. You can close a tier instead.'
        : 'This event already has bookings, so price tiers can not be added. Create a new event to use price tiers.'
    );
  }

  if (removedTierIds.length > 0) {
    const db = getDB();
    const inUse = removedTierIds.some((id) => (sold[id] || 0) > 0) || !!(await db.collection('bookings').findOne(
      { eventId: { $in: [event._id, String(event._id)] }, tierId: { $in: removedTierIds }, status: { $in: ['pending', 'booked'] } },
      { projection: { _id: 1 } }
    ));
    if (inUse) {
      throw new EventTiersError('TIER_HAS_BOOKINGS', 'A price tier that has bookings can not be deleted. Close it instead.');
    }
  }

  if (nowTiered) {
    Object.assign(updateData, { pricingTiers: tiers }, pricingTiers.deriveEventTierFields(tiers));
  } else {
    // back to the single price: the request carries eventPricePerGuest / eventMaxGuest as usual
    Object.assign(updateData, { pricingTiers: [], hasTiers: false, eventPriceMin: null, eventPriceMax: null });
  }
}

/** Tiers an organiser saved on an event also go to their reusable list (best effort, never blocks the save). */
async function rememberTiers(organiserId, tiers) {
  try {
    await PricingTierTemplate.upsertMany(organiserId, tiers);
  } catch (err) {
    console.error('[price-tiers] could not save tiers to the organiser list:', err.message);
  }
}

/** Move the early-bird end dates of a copied event by the same offset as its date (recurring series). */
function shiftTierDates(tiers, offsetMs) {
  if (!Array.isArray(tiers) || offsetMs === 0) return tiers;
  return tiers.map((t) => (t.endsAt ? { ...t, endsAt: new Date(new Date(t.endsAt).getTime() + offsetMs) } : t));
}

module.exports = {
  EventTiersError,
  eventHasBookings,
  soldByTier,
  prepareTiersForCreate,
  applyTiersToUpdate,
  rememberTiers,
  shiftTierDates,
  seedOccupancy,
  isTieredEventFull,
};
