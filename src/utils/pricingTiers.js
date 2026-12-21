/**
 * Price tiers for an event (see multiple-price-tiers-plan.md).
 *
 * Pure helpers, no database access: validating what an organiser sends, deriving the event fields that
 * depend on the tiers, working out the status of each tier from the sold counts, and the booking checks.
 *
 * An event with no `pricingTiers` (absent or empty) keeps the single `eventPricePerGuest` exactly as before.
 * For a tiered event:
 *   eventMaxGuest       = sum of the tier spots (capacity is derived, never typed in)
 *   eventPricePerGuest  = lowest tier price (so every reader that only displays a price keeps working)
 *   eventPriceMin / Max = price range shown on cards; hasTiers = true
 */
const crypto = require('crypto');

const MAX_TIERS = 5;
const MAX_NAME_LENGTH = 40;
const MAX_DESCRIPTION_LENGTH = 120;
const MAX_TIER_PRICE = 100000;
const MAX_TIER_SPOTS = 1000;
/** A tier with this many seats left or fewer shows "N spots left". */
const LOW_SPOTS_THRESHOLD = 3;
const TIER_ID_PATTERN = /^[A-Za-z0-9_-]{3,40}$/;

/** Error with a stable code the app maps to a friendly message. */
class TierError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'TierError';
    this.code = code;
    this.statusCode = 400;
    this.extra = extra;
  }
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const newTierId = () => `t_${crypto.randomBytes(5).toString('hex')}`;

const isValidTierId = (id) => typeof id === 'string' && TIER_ID_PATTERN.test(id);

/** True when the event sells through price tiers. */
const hasTiers = (event) => !!event && Array.isArray(event.pricingTiers) && event.pricingTiers.length > 0;

/**
 * Read what the app sent. Event creation goes through multer, so tiers usually arrive as a JSON string.
 * @returns {Array|undefined|null} undefined = not sent (leave tiers alone), [] = no tiers, null = unreadable
 */
function parseTiersInput(raw) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch (e) {
      return null;
    }
  }
  return null;
}

const toInt = (v) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return Number.isInteger(n) ? n : NaN;
};

/**
 * Validate and normalise the tiers an organiser sent.
 *
 * @param {Array} rawTiers tiers from the app (new ones have no tierId)
 * @param {Object} [opts]
 * @param {Array}  [opts.existingTiers] tiers already stored on the event (edit)
 * @param {Object} [opts.soldByTier]    { tierId: seats sold } (edit)
 * @param {Date|string|null} [opts.eventStart] event start, early bird must end before it
 * @param {Date}   [opts.now]
 * @returns {{ tiers: Array, errors: string[], removedTierIds: string[], addedCount: number }}
 */
function normalizeTiers(rawTiers, opts = {}) {
  const { existingTiers = [], soldByTier = {}, eventStart = null, now = new Date() } = opts;
  const errors = [];
  const tiers = [];
  const seenNames = new Set();
  const seenIds = new Set();
  const existingById = new Map((existingTiers || []).map((t) => [t.tierId, t]));
  const list = Array.isArray(rawTiers) ? rawTiers : [];

  if (list.length > MAX_TIERS) {
    errors.push(`An event can have at most ${MAX_TIERS} price tiers`);
  }

  list.slice(0, MAX_TIERS).forEach((raw, index) => {
    const label = `Tier ${index + 1}`;
    if (!raw || typeof raw !== 'object') {
      errors.push(`${label} is not valid`);
      return;
    }

    // A client can only refer to tiers that already exist on this event; anything else is a new tier
    const existing = isValidTierId(raw.tierId) ? existingById.get(raw.tierId) : undefined;
    const tierId = existing ? existing.tierId : newTierId();
    if (seenIds.has(tierId)) {
      errors.push(`${label} is listed twice`);
      return;
    }
    seenIds.add(tierId);

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) errors.push(`${label}: name is required`);
    else if (name.length > MAX_NAME_LENGTH) errors.push(`${label}: name must be ${MAX_NAME_LENGTH} characters or fewer`);
    if (name) {
      const key = name.toLowerCase();
      if (seenNames.has(key)) errors.push(`${label}: another tier is already called "${name}"`);
      seenNames.add(key);
    }

    const price = round2(Number(raw.price));
    if (!Number.isFinite(price) || price <= 0) errors.push(`${label}: price must be more than 0`);
    else if (price > MAX_TIER_PRICE) errors.push(`${label}: price is too high`);

    let description = null;
    if (raw.description !== undefined && raw.description !== null && String(raw.description).trim() !== '') {
      description = String(raw.description).trim();
      if (description.length > MAX_DESCRIPTION_LENGTH) {
        errors.push(`${label}: description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer`);
      }
    }

    // kind never changes after the tier is created
    const kind = existing ? (existing.kind || 'standard') : (raw.kind === 'early_bird' ? 'early_bird' : 'standard');

    const sold = Number(soldByTier[tierId]) || 0;
    const wantsClosed = raw.status === 'closed' || (existing && existing.status === 'closed' && raw.status !== 'active');
    let status = wantsClosed ? 'closed' : 'active';

    let spots = toInt(raw.spots);
    if (status === 'closed') {
      // Closing a tier freezes its spots to what it has sold
      spots = sold;
    } else if (Number.isNaN(spots) || spots < 1) {
      errors.push(`${label}: total spots must be a whole number of at least 1`);
    } else if (spots > MAX_TIER_SPOTS) {
      errors.push(`${label}: total spots can't be more than ${MAX_TIER_SPOTS}`);
    } else if (spots < sold) {
      errors.push(`${label}: total spots can't be lower than the ${sold} already booked`);
    }

    let maxPerPerson = toInt(raw.maxPerPerson === undefined && existing ? existing.maxPerPerson : raw.maxPerPerson);
    if (Number.isNaN(maxPerPerson)) maxPerPerson = 1;
    if (status === 'active') {
      if (maxPerPerson < 1) errors.push(`${label}: max per person must be at least 1`);
      else if (Number.isInteger(spots) && maxPerPerson > spots) {
        errors.push(`${label}: max per person can't be more than the total spots`);
      }
    }

    let endsAt = null;
    if (kind === 'early_bird' && raw.endsAt !== undefined && raw.endsAt !== null && raw.endsAt !== '') {
      const d = new Date(raw.endsAt);
      if (Number.isNaN(d.getTime())) {
        errors.push(`${label}: early bird end date is not a valid date`);
      } else {
        endsAt = d;
        const unchanged = existing && existing.endsAt && new Date(existing.endsAt).getTime() === d.getTime();
        if (!unchanged) {
          if (d.getTime() <= now.getTime()) errors.push(`${label}: early bird end date must be in the future`);
          if (eventStart && d.getTime() > new Date(eventStart).getTime()) {
            errors.push(`${label}: early bird must end before the event starts`);
          }
        }
      }
    }

    tiers.push({
      tierId,
      name,
      price: Number.isFinite(price) ? price : 0,
      description,
      kind,
      spots: Number.isInteger(spots) ? spots : 0,
      maxPerPerson: Number.isInteger(maxPerPerson) ? maxPerPerson : 1,
      endsAt,
      status,
      order: index,
      createdAt: existing && existing.createdAt ? existing.createdAt : now,
    });
  });

  const removedTierIds = [...existingById.keys()].filter((id) => !seenIds.has(id));
  const addedCount = tiers.filter((t) => !existingById.has(t.tierId)).length;
  return { tiers, errors, removedTierIds, addedCount };
}

/** Event fields that follow from the tiers. Empty tiers = back to the single price. */
function deriveEventTierFields(tiers) {
  const list = Array.isArray(tiers) ? tiers : [];
  if (list.length === 0) {
    return { hasTiers: false, eventPriceMin: null, eventPriceMax: null };
  }
  const selling = list.filter((t) => t.status !== 'closed');
  const priced = (selling.length > 0 ? selling : list).map((t) => t.price);
  const min = Math.min(...priced);
  const max = Math.max(...priced);
  const capacity = list.reduce((sum, t) => sum + (Number(t.spots) || 0), 0);
  return {
    hasTiers: true,
    eventPriceMin: min,
    eventPriceMax: max,
    eventPricePerGuest: min,
    eventMaxGuest: capacity,
  };
}

/** Why a tier can't be bought right now, or null when it can. Needs the sold counts. */
function tierSaleState(tier, sold, totalLeft, now = new Date()) {
  if (tier.status === 'closed') return { status: 'closed', left: 0 };
  const left = Math.max(0, Math.min((Number(tier.spots) || 0) - (Number(sold) || 0), totalLeft));
  if (tier.endsAt && new Date(tier.endsAt).getTime() <= now.getTime()) return { status: 'ended', left };
  if (left <= 0) return { status: 'sold_out', left: 0 };
  if (left <= LOW_SPOTS_THRESHOLD) return { status: 'low', left };
  return { status: 'available', left };
}

/**
 * The tiers as the app shows them: ready to render, nothing to calculate. Closed tiers are hidden.
 * @param {Object} event
 * @param {{ reserved?: number, tiers?: Object }|null} occupancy the event's counter document (null = nothing sold)
 * @param {Object|null} heldByUser { tierId: seats this player already holds on the event }
 */
function buildPublicTiers(event, occupancy, now = new Date(), heldByUser = null) {
  if (!hasTiers(event)) return [];
  const capacity = Number(event.eventMaxGuest) || 0;
  const reserved = Number(occupancy && occupancy.reserved) || 0;
  const totalLeft = Math.max(0, capacity - reserved);
  const soldMap = (occupancy && occupancy.tiers) || {};

  return event.pricingTiers
    .filter((t) => t.status !== 'closed')
    .slice()
    .sort((a, b) => (a.order || 0) - (b.order || 0))
    .map((t) => {
      const sold = Number(soldMap[t.tierId]) || 0;
      const { status, left } = tierSaleState(t, sold, totalLeft, now);
      const held = (heldByUser && Number(heldByUser[t.tierId])) || 0;
      const buyable = status === 'available' || status === 'low';
      return {
        tierId: t.tierId,
        name: t.name,
        price: t.price,
        description: t.description || null,
        kind: t.kind || 'standard',
        status,
        spotsLeft: status === 'low' ? left : null,
        // seats that can still be bought in this tier right now (0 when it can't be bought)
        seatsLeft: buyable ? left : 0,
        endsAt: t.kind === 'early_bird' && t.endsAt ? new Date(t.endsAt).toISOString() : null,
        maxPerPerson: t.maxPerPerson,
        maxForYou: buyable ? Math.max(0, Math.min(t.maxPerPerson - held, left)) : 0,
      };
    });
}

/**
 * Is a tiered event "full"? It is when no tier can be bought any more: every tier is sold out, ended or closed
 * (an early bird that ended with seats left over does not keep the event open). Also gives the seats still
 * buyable, which never exceed what the event total has left.
 * @param {Array} publicTiers result of buildPublicTiers
 */
function tieredAvailability(publicTiers, totalLeft) {
  const buyable = publicTiers.filter((t) => t.status === 'available' || t.status === 'low');
  const seats = buyable.reduce((sum, t) => sum + t.seatsLeft, 0);
  return { isFull: buyable.length === 0, seatsLeft: Math.max(0, Math.min(seats, totalLeft)) };
}

/**
 * Pick the tier for a booking and check the player can buy `qty` seats of it.
 *
 * `checkWindow` / `checkRoom` are true when quoting or starting a booking. They are false when a paid booking
 * is being confirmed: the tier and price saved on the booking are honoured (a player who started paying
 * before an early bird ended is not refused afterwards). The atomic seat reservation still enforces the cap.
 *
 * @returns {Object|null} the stored tier, or null when the event has no tiers
 * @throws {TierError}
 */
function resolveTierForBooking(event, tierId, qty, ctx = {}) {
  const { occupancy = null, held = 0, now = new Date(), checkWindow = true, checkRoom = true } = ctx;
  if (!hasTiers(event)) return null;

  if (!tierId) {
    throw new TierError('TIER_REQUIRED', 'Choose a ticket to book this event. If you do not see tickets, update the app.');
  }
  const tier = event.pricingTiers.find((t) => t.tierId === String(tierId));
  if (!tier) throw new TierError('TIER_NOT_FOUND', 'That ticket is no longer available');
  if (tier.status === 'closed') throw new TierError('TIER_CLOSED', 'That ticket is no longer on sale');
  if (checkWindow && tier.endsAt && new Date(tier.endsAt).getTime() <= now.getTime()) {
    throw new TierError('TIER_ENDED', `${tier.name} has ended`);
  }

  const seats = Number.isInteger(qty) && qty >= 1 ? qty : 1;
  if (checkRoom) {
    const capacity = Number(event.eventMaxGuest) || 0;
    const reserved = Number(occupancy && occupancy.reserved) || 0;
    const sold = Number(occupancy && occupancy.tiers && occupancy.tiers[tier.tierId]) || 0;
    const left = Math.max(0, Math.min(tier.spots - sold, capacity - reserved));
    if (left <= 0) throw new TierError('TIER_SOLD_OUT', `${tier.name} is sold out`);
    if (seats > left) {
      throw new TierError('TIER_NOT_ENOUGH_SPOTS', `Only ${left} spot${left === 1 ? '' : 's'} left for ${tier.name}`, { spotsLeft: left });
    }
  }
  if (held + seats > tier.maxPerPerson) {
    const canStill = Math.max(0, tier.maxPerPerson - held);
    throw new TierError(
      'TIER_LIMIT_PER_PERSON',
      canStill === 0
        ? `You already have the maximum of ${tier.maxPerPerson} for ${tier.name}`
        : `You can book at most ${canStill} more for ${tier.name}`,
      { maxPerPerson: tier.maxPerPerson, held }
    );
  }
  return tier;
}

/**
 * `EventJoin.join` / `addGuests` option for the tier a saved booking or payment belongs to. Empty for an
 * event without tiers (and for a booking without a tier, which can only be an invited / complimentary seat).
 */
function tierJoinOption(event, saved) {
  if (!hasTiers(event) || !saved || !saved.tierId) return {};
  const tier = event.pricingTiers.find((t) => t.tierId === saved.tierId);
  return tier ? { tier: { tierId: tier.tierId, cap: tier.spots, maxPerPerson: tier.maxPerPerson } } : {};
}

/** The snapshot stored on a booking and on a seat so later edits of the tier never change what was paid. */
const tierSnapshot = (tier) => (tier ? { tierId: tier.tierId, tierName: tier.name, unitPrice: tier.price } : null);

module.exports = {
  MAX_TIERS,
  LOW_SPOTS_THRESHOLD,
  TierError,
  newTierId,
  isValidTierId,
  hasTiers,
  parseTiersInput,
  normalizeTiers,
  deriveEventTierFields,
  tierSaleState,
  buildPublicTiers,
  tieredAvailability,
  resolveTierForBooking,
  tierJoinOption,
  tierSnapshot,
};
