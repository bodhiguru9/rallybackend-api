/**
 * Add guests after booking: eligibility, add-on confirmation, guest removal and whole-party cancellation.
 *
 * Model (see add-guests-after-booking-plan.md):
 * - the player keeps ONE join per occurrence; guests added later are folded into it (EventJoin.addGuests) and
 *   every seat has a ledger entry that remembers which booking paid for it;
 * - each add-on is its own Booking (kind 'addon', parentBookingId, addedSeats) with its own Payment/PaymentIntent,
 *   so Stripe, promo redemptions and refunds stay one-to-one with a booking;
 * - removing a guest frees the seat immediately and refunds that seat's share of the booking that paid for it.
 */
const stripe = require('stripe');
const { ObjectId } = require('mongodb');
const Booking = require('../models/Booking');
const Payment = require('../models/Payment');
const EventJoin = require('../models/EventJoin');
const User = require('../models/User');
const Notification = require('../models/Notification');
const GuestAddRequest = require('../models/GuestAddRequest');
const Waitlist = require('../models/Waitlist');
const promoRedemption = require('./promoRedemption.service');
const pricingService = require('./pricing.service');
const pricingTiers = require('../utils/pricingTiers');
const guestNotify = require('./guestNotification.service');
const { findEventById } = require('../utils/eventHelper');
const { calculateSeatRefund, calculateRemainingRefund, toCents } = require('../utils/refundHelper');
const { sendWaitlistSpotAvailableNotification } = require('./eventNotification.service');

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const MAX_NAME_LENGTH = 100;
const MAX_PHONE_LENGTH = 30;

class GuestError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message);
    this.name = 'GuestError';
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

let stripeInstance = null;
const getStripe = () => {
  if (!stripeInstance) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) throw new Error('Stripe credentials not configured. Please set STRIPE_SECRET_KEY.');
    stripeInstance = stripe(secretKey);
  }
  return stripeInstance;
};

const normalizeIso = (value) => {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const sameId = (a, b) => !!a && !!b && String(a) === String(b);
const maxGuestOf = (event) => (event.eventMaxGuest !== undefined ? event.eventMaxGuest : (event.gameSpots || 0));

/** Private events and approval-required events need the organiser to approve added guests. */
const isApprovalRequired = (event) => {
  const isPrivate = event.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event.visibility === 'private');
  return !!(isPrivate || event.eventApprovalRequired === true || event.eventApprovalReq === true);
};

/**
 * Validate the guests a player wants to add. Same shape as the normal booking flow: [{ name, phone? }],
 * name required, phone optional. `seats` (if sent) must equal the number of guests.
 * @returns {{ seats: number, guests: Array<{name: string, phone: string|null}> }}
 */
function parseGuests(body = {}) {
  const raw = Array.isArray(body.guestInfo) ? body.guestInfo : [];
  const declared = body.seats !== undefined ? Number(body.seats) : (body.guestsCount !== undefined ? Number(body.guestsCount) : raw.length);

  if (!Number.isInteger(declared) || declared < 1) {
    throw new GuestError(400, 'INVALID_SEATS', 'Choose at least one guest to add');
  }
  if (raw.length !== declared) {
    throw new GuestError(400, 'GUEST_INFO_MISMATCH', `Mismatched guest info. Expected ${declared} guest(s), got ${raw.length}`);
  }

  const guests = raw.map((g, i) => {
    const name = g && typeof g.name === 'string' ? g.name.trim() : '';
    if (!name) throw new GuestError(400, 'GUEST_NAME_REQUIRED', `Guest ${i + 1} needs a name`);
    if (name.length > MAX_NAME_LENGTH) throw new GuestError(400, 'GUEST_NAME_TOO_LONG', `Guest ${i + 1}'s name is too long`);
    const phoneRaw = g.phone !== undefined && g.phone !== null ? g.phone : g.contact;
    let phone = null;
    if (phoneRaw !== undefined && phoneRaw !== null && String(phoneRaw).trim() !== '') {
      phone = String(phoneRaw).trim();
      if (phone.length > MAX_PHONE_LENGTH) throw new GuestError(400, 'GUEST_PHONE_INVALID', `Guest ${i + 1}'s phone number is too long`);
    }
    return { name, phone };
  });

  return { seats: declared, guests };
}

/** Same guests, same order? (an approval only covers the exact guests the organiser saw) */
const sameGuests = (a = [], b = []) =>
  a.length === b.length && a.every((g, i) => (g.name || '') === (b[i].name || '') && (g.phone || null) === (b[i].phone || null));

/** Load the primary booking, event and join a player is adding guests to, and check the booking is theirs and live. */
async function loadPartyContext({ userId, bookingId }) {
  let booking = await Booking.findById(bookingId);
  if (!booking) throw new GuestError(404, 'BOOKING_NOT_FOUND', 'Booking not found');
  if (!sameId(booking.userId, userId)) throw new GuestError(403, 'NOT_AUTHORIZED', 'Not authorized to change this booking');
  if (booking.kind === 'addon') {
    // An add-on id is accepted too: the party always hangs off the player's original booking.
    const parent = booking.parentBookingId ? await Booking.findById(booking.parentBookingId) : null;
    if (!parent) throw new GuestError(404, 'BOOKING_NOT_FOUND', 'Original booking not found');
    booking = parent;
  }
  if (booking.status !== 'booked') {
    throw new GuestError(400, 'BOOKING_NOT_ACTIVE', 'Only a confirmed booking can have guests added');
  }

  const event = await findEventById(booking.eventId);
  if (!event) throw new GuestError(404, 'EVENT_NOT_FOUND', 'Event not found');

  const join = await EventJoin.getJoin(booking.userId, event._id, booking.occurrenceStart);
  if (!join) throw new GuestError(400, 'NOT_JOINED', 'You are no longer part of this event');

  return { booking, event, join };
}

/** Is this occurrence already over? (same rule bookEvent uses: end time, or start + 1h) */
function occurrenceEnded(booking, event) {
  const start = booking.occurrenceStart || event.eventDateTime;
  const end = booking.occurrenceEnd || event.eventEndDateTime || null;
  const endTime = end ? new Date(end) : (start ? new Date(new Date(start).getTime() + 60 * 60 * 1000) : null);
  return !!endTime && new Date() > endTime;
}

/**
 * Throws unless `seats` more seats can be added right now. Returns the spots snapshot.
 * Tiered event + `tierId`: also checks that tier (on sale, room, the player's per-person limit) and leaves it
 * on `ctx.tier`. Without a `tierId` only the event total is checked (the approval request is made before a
 * tier is chosen; paying always needs one).
 */
async function assertCanAdd(ctx, seats, tierId = null) {
  const { booking, event } = ctx;
  if (event.eventOurGuestAllowed === false) {
    throw new GuestError(400, 'GUESTS_NOT_ALLOWED', 'The organiser does not allow guests for this event');
  }
  if (occurrenceEnded(booking, event)) {
    throw new GuestError(400, 'OCCURRENCE_ENDED', 'Cannot add guests to an event that has ended');
  }
  const maxGuest = maxGuestOf(event);
  const occupied = await EventJoin.getParticipantCount(event._id, booking.occurrenceStart);
  const available = maxGuest - occupied;
  const spotsInfo = { totalSpots: maxGuest, spotsBooked: occupied, spotsLeft: Math.max(0, available) };
  if (available <= 0) {
    throw new GuestError(400, 'EVENT_FULL', 'Event is full. No spots are left for more guests.', { spotsInfo: { ...spotsInfo, spotsFull: true } });
  }
  if (seats > available) {
    throw new GuestError(400, 'NOT_ENOUGH_SPOTS', `Only ${available} spot(s) available. You are trying to add ${seats}.`, { spotsInfo });
  }
  if (tierId && pricingTiers.hasTiers(event)) {
    const occupancy = await EventJoin.getOccupancy(event._id, booking.occurrenceStart);
    const held = (ctx.join && ctx.join.tierSeats && Number(ctx.join.tierSeats[String(tierId)])) || 0;
    // a TierError is answered with its own code by the controller (respondIfPromoError)
    ctx.tier = pricingTiers.resolveTierForBooking(event, tierId, seats, { occupancy, held });
  }
  return spotsInfo;
}

/** Server quote for `seats` more seats (event price x seats, promo codes, VAT) at the CURRENT price. */
function quoteAddOn(ctx, userId, seats, codes, tierId = null) {
  return pricingService.quoteDetailed({
    targetType: 'event',
    eventId: ctx.event._id,
    occurrenceStart: ctx.booking.occurrenceStart,
    guestsCount: seats,
    tierId,
    userId,
    codes,
  });
}

// ─── Refund helpers ───────────────────────────────────────────────────────

/** Player-initiated refund rule (same as cancelBooking): policy + 24h window. Organiser removals always refund. */
function playerRefundAllowed(event, occurrenceStart) {
  const policy = event.policyJoind || 'before-event';
  if (policy === 'no-refund') return { eligible: false, reason: 'Event has a no-refund policy' };
  if (policy === 'before-event' && occurrenceStart) {
    const timeToEvent = new Date(occurrenceStart).getTime() - Date.now();
    return timeToEvent >= TWENTY_FOUR_HOURS_MS
      ? { eligible: true, reason: 'Removed more than 24 hours before the event' }
      : { eligible: false, reason: 'Removed less than 24 hours before the event, so no refund applicable' };
  }
  return { eligible: false, reason: 'No refund applicable for this event or missing occurrence data' };
}

async function findPaymentForBooking(booking) {
  if (!booking) return null;
  let payment = null;
  if (booking.paymentId) payment = await Payment.findById(booking.paymentId);
  if (!payment && booking.paymentIntentId) payment = await Payment.findByStripePaymentIntentId(booking.paymentIntentId);
  return payment;
}

async function giveBackPromo(bookingObjectId, reason) {
  await promoRedemption.refund({ bookingId: bookingObjectId }, reason);
  await promoRedemption.release({ bookingId: bookingObjectId }, reason);
}

/** Create a Stripe refund; never throws. */
async function stripeRefund({ paymentIntentId, cents, key }) {
  try {
    const refund = await getStripe().refunds.create(
      { payment_intent: paymentIntentId, amount: cents },
      { idempotencyKey: key }
    );
    return { ok: true, refundId: refund.id, status: refund.status || 'succeeded' };
  } catch (err) {
    return { ok: false, error: err.message || 'Refund failed at Stripe' };
  }
}

/** Payment can be refunded through Stripe (paid by card, still 'success'). */
const isStripeRefundable = (payment) =>
  !!payment && payment.status === 'success' && payment.paymentMethod !== 'promo_free' && !!payment.stripePaymentIntentId;

// ─── Confirm an add-on (payment succeeded, or free) ───────────────────────

/** Payment succeeded for an add-on that can no longer be fulfilled: give the money back and close it. */
async function autoRefundAddOn(booking, payment, reason, userMessage) {
  await Booking.updateStatus(booking.bookingId, 'failed');
  if (booking.guestRequestId) await GuestAddRequest.release(booking.guestRequestId, booking._id);
  if (payment && isStripeRefundable(payment)) {
    try {
      const refund = await getStripe().refunds.create({ payment_intent: payment.stripePaymentIntentId }, { idempotencyKey: `refund_${payment.stripePaymentIntentId}` });
      await Payment.markRefunded(payment.paymentId || payment._id, {
        refundId: refund.id,
        refundStatus: refund.status || 'succeeded',
        refundAmount: payment.finalAmount || payment.amount || 0,
        refundedAt: new Date(),
        refundReason: reason,
      });
      await promoRedemption.refund({ stripePaymentIntentId: payment.stripePaymentIntentId }, 'addon_auto_refund');
      await Notification.create(booking.userId, 'refund_initiated', 'Refund Initiated', userMessage, {
        eventId: booking.eventId,
        bookingId: booking.bookingId,
        refundAmount: payment.finalAmount || payment.amount || 0,
      });
    } catch (err) {
      console.error('addGuests: auto-refund failed:', err.message);
    }
  } else {
    // free / 100%-code add-on: give back a confirmed promo use as well as a reserved one
    await giveBackPromo(booking._id, 'addon_not_fulfilled');
  }
  return { result: 'refunded', reason };
}

/**
 * Apply a paid (or free) add-on booking to the join. Idempotent and safe under concurrency:
 * EventJoin.addGuests adds the seats at most once per booking, and the booking only flips to 'booked' afterwards,
 * so a crash between the two is healed by calling this again (the webhook retry / verifyPayment does).
 *
 * @returns {Promise<{ result: 'confirmed'|'already'|'refunded'|'ignored', applied?: boolean }>}
 */
async function confirmAddOn(bookingRef) {
  const booking = await Booking.findById(bookingRef);
  if (!booking || booking.kind !== 'addon') return { result: 'ignored' };
  if (booking.status === 'booked') {
    // Seats may still be missing if a previous attempt crashed between the two steps: re-apply (idempotent).
    const retry = await applyToJoin(booking);
    if (retry.result === 'refunded') return retry;
    return { result: retry.applied ? 'confirmed' : 'already', applied: retry.applied };
  }

  const payment = await findPaymentForBooking(booking);
  if (booking.status !== 'pending') {
    // Paid, but the add-on was closed meanwhile (the party was cancelled, or the player cancelled it)
    if (payment && payment.status === 'success' && payment.refundStatus !== 'succeeded' && payment.status !== 'refunded') {
      return autoRefundAddOn(booking, payment, 'Booking was cancelled before this payment completed',
        'Your payment for added guests arrived after your booking was cancelled, so we refunded it automatically.');
    }
    return { result: 'ignored' };
  }

  const applied = await applyToJoin(booking, payment);
  if (applied.result === 'refunded') return applied;

  await Booking.updateStatus(booking.bookingId, 'booked', { bookedAt: new Date() });
  if (booking.guestRequestId) await GuestAddRequest.markPaid(booking.guestRequestId, booking._id);

  if (applied.applied) {
    notifyAdded(booking, applied.join).catch((err) => console.error('addGuests: notify failed:', err.message));
  }
  return { result: 'confirmed', applied: applied.applied };
}

async function applyToJoin(booking, payment = null) {
  const primary = booking.parentBookingId ? await Booking.findById(booking.parentBookingId) : null;
  if (!primary || primary.status !== 'booked') {
    return autoRefundAddOn(booking, payment || (await findPaymentForBooking(booking)), 'Original booking was cancelled before the guests were added',
      'Your booking was cancelled before the added guests were confirmed, so we refunded the payment automatically.');
  }
  const event = await findEventById(booking.eventId);
  let res;
  try {
    res = await EventJoin.addGuests(booking.userId, booking.eventId, booking.occurrenceStart, {
      bookingId: booking._id,
      primaryBookingId: primary._id,
      guests: (booking.guestInfo || []).map((g) => ({ name: g.name, phone: g.phone || g.contact || null, pricePaid: null })),
      capacityLimit: event ? maxGuestOf(event) : undefined,
      ...pricingTiers.tierJoinOption(event, booking),
    });
  } catch (err) {
    if (err.code === 'EVENT_FULL') {
      return autoRefundAddOn(booking, payment || (await findPaymentForBooking(booking)), 'Event filled up before payment completed',
        `Your payment was successful, but "${(event && event.eventName) || 'the event'}" filled up before the guests were added. We have refunded your payment automatically.`);
    }
    throw err;
  }
  if (res.reason === 'tier_limit') {
    return autoRefundAddOn(booking, payment || (await findPaymentForBooking(booking)), 'Per-person ticket limit reached',
      'Your payment for added guests could not be applied because it would go over the per-person limit for that ticket, so we refunded it automatically.');
  }
  if (res.reason === 'no_join') {
    return autoRefundAddOn(booking, payment || (await findPaymentForBooking(booking)), 'You are no longer part of this event',
      'Your payment for added guests could not be applied because your booking is no longer active, so we refunded it automatically.');
  }
  return { result: 'confirmed', applied: !!res.applied, join: res.join };
}

async function notifyAdded(booking, join) {
  const [user, event] = await Promise.all([User.findById(booking.userId), findEventById(booking.eventId)]);
  if (!user || !event) return;
  const guests = booking.guestInfo || [];
  const totalSeats = (join && join.guestsCount) || guests.length + 1;
  await Promise.all([
    guestNotify.sendGuestsAddedPlayerNotification({ user, event, booking, guests, totalSeats }),
    guestNotify.sendGuestsAddedHostNotification({ player: user, event, booking, guests, totalSeats }),
  ]);
}

/**
 * An approved request for a FREE add-on (event price 0): there is no payment step, so the guests are added as soon
 * as the organiser approves. Returns null when the add-on is not free (the player then pays with the normal call).
 * @returns {Promise<null | { booking: Object, outcome: Object }>}
 */
async function addGuestsForFreeApproval({ request, event, primary }) {
  // A tiered event is always paid and the player picks the tier when paying: nothing is added for free here
  if (pricingTiers.hasTiers(event)) return null;
  const ctx = { booking: primary, event };
  const { quote } = await quoteAddOn(ctx, request.userId, request.seats, []);
  if (Math.round(quote.finalAmount * 100) > 0) return null;

  const booking = await Booking.create({
    userId: request.userId,
    eventId: event._id,
    parentEventId: primary.parentEventId || event.eventId,
    occurrenceStart: primary.occurrenceStart,
    occurrenceEnd: primary.occurrenceEnd,
    timeZone: primary.timeZone || null,
    kind: 'addon',
    parentBookingId: primary._id,
    addedSeats: request.seats,
    guestInfo: request.guestInfo,
    guestRequestId: request._id,
    status: 'pending',
    amount: 0,
    discountAmount: 0,
    finalAmount: 0,
  });
  const claimed = await GuestAddRequest.claim(request._id, booking._id);
  if (!claimed) {
    await Booking.updateStatus(booking.bookingId, 'failed');
    return null;
  }
  const outcome = await confirmAddOn(booking._id);
  return { booking, outcome };
}

// ─── Remove / edit a guest ────────────────────────────────────────────────

/** Notify waitlisted players that a seat opened (fire-and-forget, same as a cancel). */
function notifyWaitlistSpot(event) {
  Waitlist.getEventWaitlist(event._id)
    .then((list) => {
      (list || []).forEach((item) => {
        if (item.user) {
          sendWaitlistSpotAvailableNotification({ user: item.user, event }).catch((err) =>
            console.error('Waitlist notification failed:', err.message)
          );
        }
      });
    })
    .catch((err) => console.error('Error fetching waitlist for notification:', err.message));
}

/** The join of a player for an occurrence; without an occurrence, their most recent join for the event. */
async function findJoin(userId, eventId, occurrenceStart) {
  if (occurrenceStart) return EventJoin.getJoin(userId, eventId, occurrenceStart);
  const { getDB } = require('../config/database');
  const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
  const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;
  return getDB().collection('eventJoins').findOne({ userId: userObjectId, eventId: eventObjectId }, { sort: { joinedAt: -1 } });
}

/**
 * Remove one guest from a party. The seat is freed first (atomic on the guest's status, so a double tap or a
 * player/organiser race cannot refund twice), then the seat's share of the booking that paid for it is refunded
 * when the rules allow: a player follows the event policy and 24h window; an organiser removal always refunds.
 * Outside the window the seat is still freed, just without a refund.
 *
 * @param {Object} p { role: 'player'|'organiser', actorId, ownerUserId, eventId, occurrenceStart, guestId }
 */
async function removeGuest({ role, actorId, ownerUserId, eventId, occurrenceStart = null, guestId }) {
  const event = await findEventById(eventId);
  if (!event) throw new GuestError(404, 'EVENT_NOT_FOUND', 'Event not found');

  let join = await findJoin(ownerUserId, event._id, occurrenceStart);
  if (!join) throw new GuestError(404, 'NOT_JOINED', 'This player has not joined the event');
  const occ = join.occurrenceStart;

  const primary = await Booking.findPrimaryBooked(ownerUserId, event._id, occ);
  join = await EventJoin.ensureGuestLedger(join, primary ? primary._id : null);

  const guest = (join.guests || []).find((g) => g.guestId === String(guestId));
  if (!guest) throw new GuestError(404, 'GUEST_NOT_FOUND', 'Guest not found');
  if (guest.status !== 'active') throw new GuestError(409, 'GUEST_ALREADY_REMOVED', 'This guest was already removed');

  // Time rules: a player can only change their party before it starts, an organiser until it ends.
  const start = occ || event.eventDateTime;
  if (role === 'player' && start && new Date(start) <= new Date()) {
    throw new GuestError(400, 'EVENT_STARTED', 'Cannot remove a guest. Event has already started.');
  }
  if (role === 'organiser') {
    const end = join.occurrenceEnd || event.eventEndDateTime;
    const endTime = end ? new Date(end) : (start ? new Date(new Date(start).getTime() + 60 * 60 * 1000) : null);
    if (endTime && new Date() > endTime) throw new GuestError(400, 'OCCURRENCE_ENDED', 'This event has already ended');
  }

  const payingBooking = guest.bookingId ? await Booking.findById(guest.bookingId) : primary;

  // 1) free the seat (atomic)
  const removal = await EventJoin.removeGuest(ownerUserId, event._id, occ, guest.guestId, {
    removedBy: actorId ? new ObjectId(String(actorId)) : null,
    removedByRole: role,
  });
  if (!removal.removed) throw new GuestError(409, 'GUEST_ALREADY_REMOVED', 'This guest was already removed');

  // 2) refund the seat's share of the booking that paid for it
  const refund = { eligible: false, processed: false, amount: 0, message: 'No payment to refund', failed: false };
  const isAddOn = !!payingBooking && payingBooking.kind === 'addon';
  const activeLeftOnBooking = payingBooking
    ? (removal.join.guests || []).filter((g) => g.status === 'active' && g.guestId !== guest.guestId && sameId(g.bookingId, payingBooking._id)).length
    : 0;
  const lastSeatOfAddOn = isAddOn && activeLeftOnBooking === 0;

  const payment = await findPaymentForBooking(payingBooking);
  if (payment && payment.status === 'success') {
    // Nothing is refunded once the occurrence has started (same rule as removePlayer / removeParticipant and
    // cancelAddOns); before that an organiser removal always refunds and a player follows the event policy.
    const hasStarted = !!start && new Date(start) <= new Date();
    const rule = hasStarted
      ? { eligible: false, reason: 'Event has already started, so no refund applicable' }
      : role === 'organiser'
        ? { eligible: true, reason: 'Removed by organiser (5% VAT is non-refundable)' }
        : playerRefundAllowed(event, occ);
    refund.eligible = rule.eligible;
    refund.message = rule.reason;

    if (payment.paymentMethod === 'promo_free' || !payment.stripePaymentIntentId) {
      refund.message = 'Free booking: no payment to refund';
      if (lastSeatOfAddOn && rule.eligible) await giveBackPromo(payingBooking._id, 'guest_removed');
      await Payment.recordPartialRefund(payment.paymentId || payment._id, { guestId: guest.guestId, reason: refund.message, removedBy: role });
    } else if (!rule.eligible) {
      await Payment.recordPartialRefund(payment.paymentId || payment._id, { guestId: guest.guestId, refundStatus: 'not_eligible', reason: rule.reason, removedBy: role });
    } else {
      const already = toCents(payment.refundAmount);
      const seatsInBooking = isAddOn ? payingBooking.addedSeats : (payingBooking.guestsCount || 1);
      const calc = lastSeatOfAddOn
        ? calculateRemainingRefund(payment, payingBooking, already)
        : calculateSeatRefund(payment, payingBooking, seatsInBooking, already, 1);

      if (calc.refundAmountInCents <= 0) {
        refund.message = 'No refundable amount for this guest (after 5% VAT)';
        await Payment.recordPartialRefund(payment.paymentId || payment._id, { guestId: guest.guestId, refundStatus: 'not_eligible', reason: refund.message, removedBy: role });
        if (lastSeatOfAddOn) await giveBackPromo(payingBooking._id, 'guest_removed');
      } else {
        const result = await stripeRefund({
          paymentIntentId: payment.stripePaymentIntentId,
          cents: calc.refundAmountInCents,
          key: `refund_${payment.stripePaymentIntentId}_${guest.guestId}`, // per guest: a 2nd removal on the same payment must not replay the 1st refund
        });
        if (result.ok) {
          refund.processed = true;
          refund.amount = calc.refundAmount;
          refund.message = `A refund of AED ${calc.refundAmount} has been initiated (5% VAT is non-refundable) and should reflect in your account shortly.`;
          await Payment.recordPartialRefund(payment.paymentId || payment._id, {
            guestId: guest.guestId,
            refundId: result.refundId,
            refundStatus: result.status,
            refundAmount: calc.refundAmount,
            vatRetained: calc.vatAmount,
            reason: rule.reason,
            removedBy: role,
          });
          if (lastSeatOfAddOn) {
            await Payment.markRefunded(payment.paymentId || payment._id, {
              refundId: result.refundId,
              refundStatus: result.status,
              refundAmount: Math.round((already / 100 + calc.refundAmount) * 100) / 100,
              vatRetained: calc.vatAmount,
              refundedAt: new Date(),
              refundReason: rule.reason,
            });
            await giveBackPromo(payingBooking._id, 'guest_removed');
          }
        } else {
          // The seat is already free; the refund must be retried by hand. Make it visible, don't undo the removal.
          refund.failed = true;
          refund.message = result.error;
          await Payment.recordPartialRefund(payment.paymentId || payment._id, { guestId: guest.guestId, refundStatus: 'failed', reason: result.error, removedBy: role });
          console.error(`[GUESTS] Refund FAILED for guest ${guest.guestId} on payment ${payment.paymentId}: ${result.error}`);
        }
      }
    }
  }

  if (lastSeatOfAddOn && payingBooking.status === 'booked') {
    await Booking.updateStatus(payingBooking.bookingId, 'cancelled', { cancelledAt: new Date() });
  }

  // 3) tell people (fire-and-forget)
  const totalSeats = Math.max(1, (removal.join.guestsCount || 1) - 1);
  Promise.all([User.findById(ownerUserId)]).then(([player]) => {
    if (player) {
      guestNotify.sendGuestRemovedNotification({ byRole: role, player, event, guest, refundMessage: refund.processed || refund.failed ? refund.message : (role === 'organiser' ? null : refund.message), totalSeats });
    }
  }).catch((err) => console.error('guest removed notify failed:', err.message));
  notifyWaitlistSpot(event);

  return { guest: { guestId: guest.guestId, name: guest.name || null, phone: guest.phone || null }, refund, party: { guestsCount: totalSeats }, event };
}

/** Edit a guest's name / phone. Only the owning player (or the organiser) may; no money involved. */
async function updateGuest({ ownerUserId, eventId, occurrenceStart = null, guestId, name, phone }) {
  const event = await findEventById(eventId);
  if (!event) throw new GuestError(404, 'EVENT_NOT_FOUND', 'Event not found');
  const join = await findJoin(ownerUserId, event._id, occurrenceStart);
  if (!join) throw new GuestError(404, 'NOT_JOINED', 'This player has not joined the event');

  const patch = {};
  if (name !== undefined) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new GuestError(400, 'GUEST_NAME_REQUIRED', 'A guest needs a name');
    if (trimmed.length > MAX_NAME_LENGTH) throw new GuestError(400, 'GUEST_NAME_TOO_LONG', 'The name is too long');
    patch.name = trimmed;
  }
  if (phone !== undefined) {
    const p = phone === null ? '' : String(phone).trim();
    if (p.length > MAX_PHONE_LENGTH) throw new GuestError(400, 'GUEST_PHONE_INVALID', 'The phone number is too long');
    patch.phone = p || null;
  }
  if (Object.keys(patch).length === 0) throw new GuestError(400, 'NOTHING_TO_UPDATE', 'Nothing to update');

  const primary = await Booking.findPrimaryBooked(ownerUserId, event._id, join.occurrenceStart);
  await EventJoin.ensureGuestLedger(join, primary ? primary._id : null);
  const updated = await EventJoin.updateGuest(ownerUserId, event._id, join.occurrenceStart, guestId, patch);
  if (!updated) throw new GuestError(404, 'GUEST_NOT_FOUND', 'Guest not found');
  const guest = updated.guests.find((g) => g.guestId === String(guestId));
  return { guestId: guest.guestId, name: guest.name || null, phone: guest.phone || null };
}

// ─── Cancel a whole party / an add-on ─────────────────────────────────────

/** Close a never-paid (pending) add-on: cancel its PaymentIntent, return its promo use and its approval claim. */
async function cancelPendingAddOn(addon) {
  if (addon.paymentIntentId) {
    try {
      await getStripe().paymentIntents.cancel(addon.paymentIntentId);
    } catch (err) {
      console.log('PaymentIntent cancel skipped:', err.message);
    }
    const payment = await findPaymentForBooking(addon);
    if (payment && payment.status === 'pending') await Payment.updateStatus(payment.paymentId || payment._id, 'failed');
  }
  await promoRedemption.release({ bookingId: addon._id }, 'booking_cancelled');
  if (addon.guestRequestId) await GuestAddRequest.release(addon.guestRequestId, addon._id);
  await Booking.updateStatus(addon.bookingId, 'cancelled', { cancelledAt: new Date() });
}

/**
 * The player (or organiser) is cancelling / removing the whole party: settle every add-on of the primary booking.
 * Pending add-ons are voided; paid add-ons are refunded what is still refundable (player: event policy + 24h window,
 * organiser: always) and closed. The caller deletes the join (which frees every seat) and handles the primary payment.
 *
 * @returns {Promise<{ count: number, refundedTotal: number, details: Array }>}
 */
async function cancelAddOns({ primary, event, mode = 'player' }) {
  const addons = await Booking.findAddonsByParent(primary._id, ['pending', 'booked']);
  const out = { count: addons.length, refundedTotal: 0, vatRetainedTotal: 0, details: [] };

  // an unanswered / unused approval is void once the party is gone
  const open = await GuestAddRequest.findOpen(primary.userId, primary.eventId, primary.occurrenceStart);
  if (open) await GuestAddRequest.cancel(open._id);

  for (const addon of addons) {
    if (addon.status === 'pending') {
      await cancelPendingAddOn(addon);
      out.details.push({ bookingId: addon.bookingId, status: 'voided' });
      continue;
    }

    // Same rule the primary booking's refund follows: nothing is refunded once the occurrence has started
    // (organiser removals after the event used to refund add-ons but not the primary payment).
    const startedAt = primary.occurrenceStart || event.eventDateTime || event.gameStartDate;
    const hasStarted = !!startedAt && new Date(startedAt) <= new Date();
    const rule = hasStarted
      ? { eligible: false, reason: 'Event has already started, so no refund applicable' }
      : mode === 'organiser'
        ? { eligible: true, reason: 'Removed by organiser (5% VAT is non-refundable)' }
        : playerRefundAllowed(event, primary.occurrenceStart);
    const payment = await findPaymentForBooking(addon);
    const detail = { bookingId: addon.bookingId, status: 'cancelled', refunded: 0, message: rule.reason };

    if (payment && payment.status === 'success') {
      if (!rule.eligible) {
        await Payment.markRefundNotEligible(payment.paymentId || payment._id, rule.reason);
      } else if (payment.paymentMethod === 'promo_free' || !payment.stripePaymentIntentId) {
        await Payment.markRefundNotEligible(payment.paymentId || payment._id, 'Free booking: no payment to refund');
        await giveBackPromo(addon._id, 'booking_cancelled');
      } else {
        const already = toCents(payment.refundAmount);
        const calc = calculateRemainingRefund(payment, addon, already);
        if (calc.refundAmountInCents <= 0) {
          await Payment.markRefundNotEligible(payment.paymentId || payment._id, 'No refundable booking amount left');
          await giveBackPromo(addon._id, 'booking_cancelled');
        } else {
          const result = await stripeRefund({
            paymentIntentId: payment.stripePaymentIntentId,
            cents: calc.refundAmountInCents,
            key: `refund_${payment.stripePaymentIntentId}_rest`,
          });
          if (result.ok) {
            const total = Math.round((already / 100 + calc.refundAmount) * 100) / 100;
            await Payment.markRefunded(payment.paymentId || payment._id, {
              refundId: result.refundId,
              refundStatus: result.status,
              refundAmount: total,
              vatRetained: calc.vatAmount,
              refundedAt: new Date(),
              refundReason: rule.reason,
            });
            await giveBackPromo(addon._id, 'booking_cancelled');
            detail.refunded = calc.refundAmount;
            detail.vatRetained = calc.vatAmount;
            out.refundedTotal = Math.round((out.refundedTotal + calc.refundAmount) * 100) / 100;
            out.vatRetainedTotal = Math.round((out.vatRetainedTotal + calc.vatAmount) * 100) / 100;
          } else {
            await Payment.markRefundFailed(payment.paymentId || payment._id, result.error);
            detail.message = result.error;
            detail.refundFailed = true;
          }
        }
      }
    }
    await Booking.updateStatus(addon.bookingId, 'cancelled', { cancelledAt: new Date() });
    out.details.push(detail);
  }
  return out;
}

/**
 * Cancel one add-on booking by itself (POST /bookings/:addonId/cancel): every guest it paid for is removed with
 * the usual per-guest refund rules, and the add-on closes. The player and the other guests stay.
 */
async function cancelAddOnBooking({ addon, userId }) {
  if (addon.status === 'cancelled') throw new GuestError(400, 'ALREADY_CANCELLED', 'Booking is already cancelled');
  if (addon.status === 'failed') throw new GuestError(400, 'BOOKING_FAILED', 'Cannot cancel a failed booking');

  if (addon.status === 'pending') {
    await cancelPendingAddOn(addon);
    return { previousStatus: 'pending', removed: [], refundedTotal: 0 };
  }

  const join = await EventJoin.getJoin(addon.userId, addon.eventId, addon.occurrenceStart);
  const mine = ((join && join.guests) || []).filter((g) => g.status === 'active' && sameId(g.bookingId, addon._id));
  const removed = [];
  let refundedTotal = 0;
  for (const g of mine) {
    const r = await removeGuest({
      role: 'player',
      actorId: userId,
      ownerUserId: addon.userId,
      eventId: addon.eventId,
      occurrenceStart: addon.occurrenceStart,
      guestId: g.guestId,
    });
    removed.push(r.guest);
    refundedTotal = Math.round((refundedTotal + r.refund.amount) * 100) / 100;
  }
  const fresh = await Booking.findById(addon._id);
  if (fresh && fresh.status !== 'cancelled') await Booking.updateStatus(addon.bookingId, 'cancelled', { cancelledAt: new Date() });
  return { previousStatus: 'booked', removed, refundedTotal };
}

// ─── Read model for the booking-details screen ───────────────────────────

/** Party, add-on payments and approval state for a primary booking. */
async function buildPartyOverview(primary, event = null) {
  const ev = event || (await findEventById(primary.eventId));
  const join = await EventJoin.getJoin(primary.userId, primary.eventId, primary.occurrenceStart);
  const addons = await Booking.findAddonsByParent(primary._id);
  const activeAddons = addons.filter((a) => a.status === 'booked' || a.status === 'pending');

  const payments = await Promise.all(activeAddons.map((a) => findPaymentForBooking(a)));
  const guests = ((join && join.guests) || []).filter((g) => g.status === 'active');
  const latestRequest = await GuestAddRequest.findLatest(primary.userId, primary.eventId, primary.occurrenceStart);

  const maxGuest = ev ? maxGuestOf(ev) : 0;
  const occupied = ev ? await EventJoin.getParticipantCount(ev._id, primary.occurrenceStart) : 0;

  // Tiered event: the tiers a guest can be added in right now (ready to render, with this player's own limit)
  let tiers = null;
  if (ev && pricingTiers.hasTiers(ev)) {
    const occupancy = await EventJoin.getOccupancy(ev._id, primary.occurrenceStart);
    tiers = pricingTiers.buildPublicTiers(ev, occupancy, new Date(), join && join.tierSeats);
  }

  return {
    ...(tiers ? { tiers } : {}),
    guestsCount: join ? join.guestsCount || 1 : primary.guestsCount || 1,
    guests: guests.map((g) => ({ guestId: g.guestId, name: g.name || null, phone: g.phone || null, bookingId: g.bookingId ? String(g.bookingId) : null, addedAt: g.addedAt || null })),
    addOns: activeAddons.map((a, i) => ({
      bookingId: a.bookingId,
      status: a.status,
      seats: a.addedSeats,
      amount: a.amount,
      discountAmount: a.discountAmount,
      finalAmount: a.finalAmount,
      paymentStatus: payments[i] ? payments[i].status : 'not_required',
      createdAt: a.createdAt,
      bookedAt: a.bookedAt || null,
    })),
    canAddGuests: !!ev && ev.eventOurGuestAllowed !== false && primary.status === 'booked' && !occurrenceEnded(primary, ev) && maxGuest - occupied > 0,
    spotsLeft: Math.max(0, maxGuest - occupied),
    approval: {
      required: !!ev && isApprovalRequired(ev),
      request: latestRequest
        ? {
            requestId: latestRequest._id.toString(),
            status: ['pending', 'accepted'].includes(latestRequest.status) && latestRequest.expiresAt && new Date(latestRequest.expiresAt) <= new Date()
              ? 'expired'
              : latestRequest.status,
            seats: latestRequest.seats,
            guestInfo: latestRequest.guestInfo,
            expiresAt: latestRequest.expiresAt || null,
          }
        : null,
    },
  };
}

module.exports = {
  GuestError,
  getStripe,
  normalizeIso,
  maxGuestOf,
  isApprovalRequired,
  parseGuests,
  sameGuests,
  loadPartyContext,
  assertCanAdd,
  quoteAddOn,
  occurrenceEnded,
  confirmAddOn,
  removeGuest,
  updateGuest,
  cancelAddOns,
  cancelAddOnBooking,
  addGuestsForFreeApproval,
  cancelPendingAddOn,
  playerRefundAllowed,
  findPaymentForBooking,
  buildPartyOverview,
};
