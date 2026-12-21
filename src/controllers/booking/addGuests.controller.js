/**
 * Add guests after booking (player + organiser endpoints).
 *
 * Player:
 *   GET    /api/bookings/:bookingId/add-guests?seats=&promoCodes=   party overview (+ quote when seats is given)
 *   POST   /api/bookings/:bookingId/add-guests/request              ask the organiser to approve guests (approval events)
 *   POST   /api/bookings/:bookingId/add-guests/request/cancel       withdraw that request
 *   POST   /api/bookings/:bookingId/add-guests                      pay for / confirm the guests (the "Book Now" call)
 *   PATCH  /api/bookings/:bookingId/guests/:guestId                 edit a guest's name / phone
 *   DELETE /api/bookings/:bookingId/guests/:guestId                 remove a guest (refund per event policy)
 * Organiser:
 *   GET    /api/events/:eventId/guest-requests                      pending add-guest approvals
 *   POST   /api/events/:eventId/guest-requests/:requestId/accept|reject
 *   PATCH  /api/events/:eventId/participants/:userId/guests/:guestId
 *   DELETE /api/events/:eventId/participants/:userId/guests/:guestId   (always refunds a paid guest)
 */
const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const User = require('../../models/User');
const GuestAddRequest = require('../../models/GuestAddRequest');
const EventJoin = require('../../models/EventJoin');
const promoRedemption = require('../../services/promoRedemption.service');
const guestNotify = require('../../services/guestNotification.service');
const svc = require('../../services/addGuests.service');
const {
  extractCodes,
  respondIfPromoError,
  buildPromoFields,
  buildPromoMetadata,
  supersedePendingBooking,
} = require('../../services/promoCheckout.service');
const { findEventById } = require('../../utils/eventHelper');
const pricingTiers = require('../../utils/pricingTiers');
const { getDB } = require('../../config/database');

const sameId = (a, b) => !!a && !!b && String(a) === String(b);

/** GuestError -> JSON response. Returns true when handled. */
const respondIfGuestError = (res, err) => {
  if (err instanceof svc.GuestError) {
    res.status(err.statusCode).json({ success: false, error: err.message, message: err.message, code: err.code, ...err.extra });
    return true;
  }
  return false;
};

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (respondIfGuestError(res, err) || respondIfPromoError(res, err)) return;
    next(err);
  }
};

const requestView = (r) =>
  r && {
    requestId: r._id.toString(),
    status: r.status,
    seats: r.seats,
    guestInfo: r.guestInfo,
    occurrenceStart: r.occurrenceStart || null,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt || null,
    decidedAt: r.decidedAt || null,
  };

const quoteView = (quote) => ({
  originalAmount: quote.originalAmount,
  discountAmount: quote.discountAmount,
  subtotal: quote.subtotal,
  vatAmount: quote.vatAmount,
  finalAmount: quote.finalAmount,
  appliedPromos: quote.appliedPromos,
  rallyFundedDiscount: quote.rallyFundedDiscount,
  organiserFundedDiscount: quote.organiserFundedDiscount,
});

// ─── Player: overview + quote ─────────────────────────────────────────────
const getAddGuestsInfo = wrap(async (req, res) => {
  const ctx = await svc.loadPartyContext({ userId: req.user.id, bookingId: req.params.bookingId });
  const party = await svc.buildPartyOverview(ctx.booking, ctx.event);
  const data = { party };

  if (req.query.seats !== undefined) {
    const seats = parseInt(req.query.seats, 10);
    if (!Number.isInteger(seats) || seats < 1) {
      throw new svc.GuestError(400, 'INVALID_SEATS', 'Choose at least one guest to add');
    }
    const tierId = req.query.tierId || null;
    data.spots = await svc.assertCanAdd(ctx, seats, tierId);
    const { quote } = await svc.quoteAddOn(ctx, req.user.id, seats, extractCodes(req), tierId);
    data.quote = { seats, ...quoteView(quote), isFree: Math.round(quote.finalAmount * 100) <= 0 };
  }
  res.status(200).json({ success: true, data });
});

// ─── Player: ask for approval ─────────────────────────────────────────────
const requestAddGuests = wrap(async (req, res) => {
  const ctx = await svc.loadPartyContext({ userId: req.user.id, bookingId: req.params.bookingId });
  if (!svc.isApprovalRequired(ctx.event)) {
    throw new svc.GuestError(400, 'APPROVAL_NOT_REQUIRED', 'This event does not need organiser approval for added guests');
  }
  const { seats, guests } = svc.parseGuests(req.body);
  await svc.assertCanAdd(ctx, seats);

  const { request, created } = await GuestAddRequest.createOrGetOpen({
    userId: req.user.id,
    eventId: ctx.event._id,
    occurrenceStart: ctx.booking.occurrenceStart,
    occurrenceEnd: ctx.booking.occurrenceEnd,
    parentBookingId: ctx.booking._id,
    seats,
    guestInfo: guests,
    eventStart: ctx.booking.occurrenceStart || ctx.event.eventDateTime,
  });
  if (!created) {
    throw new svc.GuestError(
      409,
      request.status === 'accepted' ? 'REQUEST_ALREADY_APPROVED' : 'REQUEST_PENDING',
      request.status === 'accepted'
        ? 'You already have an approved request. Complete it, or cancel it to start a new one.'
        : 'You already have a request waiting for the organiser. Cancel it to send a different one.',
      { request: requestView(request) }
    );
  }

  const player = await User.findById(req.user.id);
  guestNotify.sendGuestRequestToHostNotification({ player, event: ctx.event, request })
    .catch((err) => console.error('guest request notify failed:', err.message));

  res.status(201).json({ success: true, message: 'Request sent to the organiser', data: { request: requestView(request) } });
});

const cancelAddGuestsRequest = wrap(async (req, res) => {
  const ctx = await svc.loadPartyContext({ userId: req.user.id, bookingId: req.params.bookingId });
  const open = await GuestAddRequest.findOpen(req.user.id, ctx.event._id, ctx.booking.occurrenceStart);
  if (!open) throw new svc.GuestError(404, 'REQUEST_NOT_FOUND', 'No open request to cancel');
  if (open.claimedByBookingId) {
    throw new svc.GuestError(409, 'PAYMENT_IN_PROGRESS', 'A payment for this request is already in progress');
  }
  await GuestAddRequest.cancel(open._id);
  res.status(200).json({ success: true, message: 'Request cancelled' });
});

// ─── Player: pay for / confirm the guests ─────────────────────────────────
const ensureStripeCustomer = async (stripeClient, user) => {
  let customerId = user.stripeCustomerId || user.stripe_customer_id || null;
  if (customerId) {
    try {
      const customer = await stripeClient.customers.retrieve(customerId);
      if (customer.deleted) customerId = null;
    } catch (e) {
      customerId = null;
    }
  }
  if (!customerId) {
    const customer = await stripeClient.customers.create({
      email: user.email || undefined,
      name: user.fullName || undefined,
      phone: user.mobileNumber || undefined,
      metadata: { mongoUserId: user._id.toString(), userId: String(user.userId) },
    });
    customerId = customer.id;
    await User.updateById(user._id, { stripeCustomerId: customerId });
  }
  return customerId;
};

const addGuests = wrap(async (req, res) => {
  const userId = req.user.id;
  const codes = extractCodes(req);

  const ctx = await svc.loadPartyContext({ userId, bookingId: req.params.bookingId });
  const { booking: primary, event } = ctx;
  const { seats, guests } = svc.parseGuests(req.body);
  const tierId = req.body.tierId || null;
  await svc.assertCanAdd(ctx, seats, tierId);

  const user = await User.findById(userId);
  if (!user) throw new svc.GuestError(404, 'USER_NOT_FOUND', 'User not found');

  // Private / approval events: the organiser must have approved exactly these guests, and an approval pays once.
  let approval = null;
  if (svc.isApprovalRequired(event)) {
    approval = req.body.requestId
      ? await GuestAddRequest.findById(req.body.requestId)
      : await GuestAddRequest.findOpen(userId, event._id, primary.occurrenceStart);
    const matches = approval
      && sameId(approval.userId, userId)
      && sameId(approval.eventId, event._id)
      && (approval.occurrenceStart || null) === (primary.occurrenceStart || null);
    if (!matches) {
      throw new svc.GuestError(403, 'APPROVAL_REQUIRED', 'The organiser must approve these guests before you can pay');
    }
    if (approval.status === 'accepted' && approval.expiresAt && new Date(approval.expiresAt) <= new Date()) {
      await GuestAddRequest.expire(approval._id);
      throw new svc.GuestError(403, 'APPROVAL_EXPIRED', 'The approval has expired. Send a new request.');
    }
    if (!GuestAddRequest.isUsable(approval)) {
      throw new svc.GuestError(403, 'APPROVAL_REQUIRED', approval.status === 'pending'
        ? 'Still waiting for the organiser to approve these guests'
        : `This request cannot be used (${approval.status})`, { request: requestView(approval) });
    }
    if (approval.seats !== seats || !svc.sameGuests(approval.guestInfo, guests)) {
      throw new svc.GuestError(400, 'APPROVAL_MISMATCH', 'These guests differ from what the organiser approved');
    }
  }

  // The player is checking out again: close their earlier unpaid add-on checkout(s) first.
  const stripeClient = svc.getStripe();
  for (const stale of await Booking.findAddonsByParent(primary._id, ['pending'])) {
    const closed = await supersedePendingBooking(stale, stripeClient);
    if (!closed) {
      throw new svc.GuestError(409, 'PAYMENT_IN_PROGRESS', 'A payment for added guests is already in progress. Please wait a moment and try again.');
    }
    if (stale.guestRequestId) await GuestAddRequest.release(stale.guestRequestId, stale._id);
  }

  // Server-side price at this moment (event price x seats, promo codes, VAT)
  const { quote, validated, target } = await svc.quoteAddOn(ctx, userId, seats, codes, tierId);
  const tierFields = pricingTiers.tierSnapshot(target.tier) || {};
  const promoFields = buildPromoFields(quote, validated);
  const amountInCents = Math.round(quote.finalAmount * 100);
  const isFree = amountInCents <= 0;

  const booking = await Booking.create({
    userId,
    eventId: event._id,
    parentEventId: primary.parentEventId || event.eventId,
    occurrenceStart: primary.occurrenceStart,
    occurrenceEnd: primary.occurrenceEnd,
    timeZone: primary.timeZone || req.body.timeZone || null,
    kind: 'addon',
    parentBookingId: primary._id,
    addedSeats: seats,
    guestInfo: guests,
    guestRequestId: approval ? approval._id : null,
    paymentId: null,
    paymentIntentId: null,
    status: 'pending',
    amount: quote.originalAmount,
    discountAmount: quote.discountAmount,
    finalAmount: quote.finalAmount,
    promoCode: promoFields.promoCode,
    appliedPromos: promoFields.appliedPromos,
    vatAmount: promoFields.vatAmount,
    rallyFundedDiscount: promoFields.rallyFundedDiscount,
    organiserFundedDiscount: promoFields.organiserFundedDiscount,
    ...tierFields,
  });

  const abandon = async (reason) => {
    await promoRedemption.release({ bookingId: booking._id }, reason);
    if (approval) await GuestAddRequest.release(approval._id, booking._id);
    await Booking.updateStatus(booking.bookingId, 'failed');
  };

  if (approval) {
    const claimed = await GuestAddRequest.claim(approval._id, booking._id);
    if (!claimed) {
      await Booking.updateStatus(booking.bookingId, 'failed');
      throw new svc.GuestError(409, 'APPROVAL_IN_USE', 'This approval is already being used for another payment');
    }
  }

  // Reserve the promo use(s) (counts toward the player's per-user limit like any other booking)
  let redemptions = [];
  if (validated.length > 0) {
    try {
      redemptions = await promoRedemption.reserve({
        quote, validated, target, userId,
        context: { bookingId: booking._id, occurrenceStart: primary.occurrenceStart },
      });
      promoFields.appliedPromos = buildPromoFields(quote, validated, redemptions).appliedPromos;
      await getDB().collection('bookings').updateOne({ _id: booking._id }, { $set: { appliedPromos: promoFields.appliedPromos } });
    } catch (reserveError) {
      await abandon('reserve_failed');
      throw reserveError;
    }
  }

  const baseEventDetails = {
    eventId: event.eventId,
    eventName: event.eventName || null,
    eventDateTime: event.eventDateTime,
    eventLocation: event.eventLocation,
  };
  const bookingView = (b) => ({
    bookingId: b.bookingId,
    kind: 'addon',
    parentBookingId: primary.bookingId,
    status: b.status,
    seats,
    amount: b.amount,
    discountAmount: b.discountAmount,
    finalAmount: b.finalAmount,
    appliedPromos: b.appliedPromos || promoFields.appliedPromos,
    vatAmount: b.vatAmount || 0,
    occurrenceStart: b.occurrenceStart,
    occurrenceEnd: b.occurrenceEnd,
    createdAt: b.createdAt,
  });

  // ── Free (price 0 or a 100% code): no Stripe, apply right away ──
  if (isFree) {
    let paymentId = null;
    if (validated.length > 0) {
      await promoRedemption.confirm({ bookingId: booking._id });
      const freePayment = await Payment.create({
        userId,
        kind: 'addon',
        bookingId: booking.bookingId,
        eventId: event._id.toString(),
        parentEventId: event.eventId,
        occurrenceStart: primary.occurrenceStart,
        occurrenceEnd: primary.occurrenceEnd,
        amount: quote.originalAmount,
        discountAmount: quote.discountAmount,
        finalAmount: quote.finalAmount,
        promoCodeId: promoFields.promoCodeId,
        promoCode: promoFields.promoCode,
        appliedPromos: promoFields.appliedPromos,
        vatAmount: promoFields.vatAmount,
        rallyFundedDiscount: promoFields.rallyFundedDiscount,
        organiserFundedDiscount: promoFields.organiserFundedDiscount,
        stripePaymentIntentId: `free_${booking.bookingId}`, // synthetic: keeps the unique index happy; not a Stripe id
        paymentMethod: 'promo_free',
        status: 'success',
        ...tierFields,
        metadata: buildPromoMetadata(quote, event.creatorId),
      });
      await promoRedemption.attach(redemptions.map((r) => r._id), { paymentId: freePayment._id });
      await Booking.updateStatus(booking.bookingId, 'pending', { paymentId: freePayment.paymentId });
      paymentId = freePayment.paymentId;
    }

    const outcome = await svc.confirmAddOn(booking._id);
    if (outcome.result === 'refunded') {
      throw new svc.GuestError(400, 'EVENT_FULL', 'The event filled up before your guests could be added.');
    }
    const fresh = await Booking.findById(booking._id);
    const party = await svc.buildPartyOverview(primary, event);
    return res.status(201).json({
      success: true,
      message: 'Guests added successfully',
      data: {
        booking: bookingView(fresh),
        event: baseEventDetails,
        party,
        paymentId,
        isFreeEvent: true,
        paymentRequired: false,
        paymentStatus: 'not_required',
      },
    });
  }

  // ── Paid: PaymentIntent, confirmed later by the webhook / verifyPayment ──
  let customerId;
  let paymentIntent;
  const organiser = event.creatorId ? await User.findById(event.creatorId).catch(() => null) : null;
  const organiserName = (organiser && (organiser.communityName || organiser.fullName)) || event.eventCreatorName || '';
  const metadata = {
    bookingId: booking.bookingId,
    bookingKind: 'addon',
    parentBookingId: primary.bookingId,
    eventId: event.eventId,
    parentEventId: event.eventId,
    occurrenceStart: primary.occurrenceStart,
    ...(primary.occurrenceEnd && { occurrenceEnd: primary.occurrenceEnd }),
    eventTitle: event.eventName || '',
    eventName: event.eventName || '',
    userId: String(userId),
    customerName: user.fullName || '',
    mobileNumber: user.mobileNumber || '',
    playerId: user.userId ? String(user.userId) : '',
    playerName: user.fullName || '',
    organiserId: event.creatorId ? String(event.creatorId) : '',
    organiserName,
    GuestCount: String(seats),
  };
  Object.assign(metadata, buildPromoMetadata(quote, event.creatorId));

  try {
    customerId = await ensureStripeCustomer(stripeClient, user);
    paymentIntent = await stripeClient.paymentIntents.create(
      {
        amount: amountInCents,
        currency: 'aed',
        customer: customerId,
        metadata,
        description: `Added guests for event: ${event.eventName || ''}`,
      },
      { idempotencyKey: `addon_${booking.bookingId}` }
    );
  } catch (stripeError) {
    await abandon('payment_intent_failed');
    throw new svc.GuestError(400, 'PAYMENT_INTENT_FAILED', stripeError.message || 'Failed to create payment intent');
  }

  const payment = await Payment.create({
    userId,
    kind: 'addon',
    bookingId: booking.bookingId,
    eventId: event._id.toString(),
    parentEventId: event.eventId,
    occurrenceStart: primary.occurrenceStart,
    occurrenceEnd: primary.occurrenceEnd,
    amount: quote.originalAmount,
    discountAmount: quote.discountAmount,
    finalAmount: quote.finalAmount,
    promoCodeId: promoFields.promoCodeId,
    promoCode: promoFields.promoCode,
    appliedPromos: promoFields.appliedPromos,
    vatAmount: promoFields.vatAmount,
    rallyFundedDiscount: promoFields.rallyFundedDiscount,
    organiserFundedDiscount: promoFields.organiserFundedDiscount,
    stripePaymentIntentId: paymentIntent.id,
    status: 'pending',
    ...tierFields,
    metadata,
  });

  if (redemptions.length > 0) {
    await promoRedemption.attach(redemptions.map((r) => r._id), { paymentId: payment._id, stripePaymentIntentId: paymentIntent.id });
  }
  await Booking.updateStatus(booking.bookingId, 'pending', { paymentId: payment.paymentId, paymentIntentId: paymentIntent.id });
  const fresh = await Booking.findById(booking._id);

  return res.status(201).json({
    success: true,
    message: 'Guests reserved. Please complete payment.',
    data: {
      booking: bookingView(fresh),
      event: baseEventDetails,
      payment: {
        paymentId: payment.paymentId,
        status: 'pending',
        originalAmount: quote.originalAmount,
        discountAmount: quote.discountAmount,
        finalAmount: quote.finalAmount,
        finalAmountInCents: amountInCents,
        currency: 'aed',
        promoCode: promoFields.promoCode,
        appliedPromos: promoFields.appliedPromos,
        vatAmount: promoFields.vatAmount,
        stripePaymentIntentId: paymentIntent.id,
      },
      paymentIntent: {
        id: paymentIntent.id,
        clientSecret: paymentIntent.client_secret,
        amount: paymentIntent.amount,
        amountInDollars: (paymentIntent.amount / 100).toFixed(2),
        currency: paymentIntent.currency,
        status: paymentIntent.status,
        description: paymentIntent.description,
      },
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      isFreeEvent: false,
      paymentRequired: true,
      paymentStatus: 'pending',
    },
  });
});

// ─── Player: edit / remove a guest ────────────────────────────────────────
const updateGuestAsPlayer = wrap(async (req, res) => {
  const ctx = await svc.loadPartyContext({ userId: req.user.id, bookingId: req.params.bookingId });
  const guest = await svc.updateGuest({
    ownerUserId: req.user.id,
    eventId: ctx.event._id,
    occurrenceStart: ctx.booking.occurrenceStart,
    guestId: req.params.guestId,
    name: req.body.name,
    phone: req.body.phone !== undefined ? req.body.phone : req.body.contact,
  });
  res.status(200).json({ success: true, message: 'Guest updated', data: { guest } });
});

const removeGuestAsPlayer = wrap(async (req, res) => {
  const ctx = await svc.loadPartyContext({ userId: req.user.id, bookingId: req.params.bookingId });
  const result = await svc.removeGuest({
    role: 'player',
    actorId: req.user.id,
    ownerUserId: req.user.id,
    eventId: ctx.event._id,
    occurrenceStart: ctx.booking.occurrenceStart,
    guestId: req.params.guestId,
  });
  const party = await svc.buildPartyOverview(ctx.booking, ctx.event);
  res.status(200).json({
    success: true,
    message: result.refund.processed ? 'Guest removed and refund initiated' : 'Guest removed',
    data: { guest: result.guest, refund: result.refund, party },
  });
});

// ─── Organiser ────────────────────────────────────────────────────────────
/** Recurring events: a guest belongs to one occurrence, so the organiser must say which (like removeParticipant). */
const occurrenceFor = (req, event) => {
  const occ = req.body.occurrenceStart || req.query.occurrenceStart || null;
  const recurring = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;
  if (recurring && !occ) {
    throw new svc.GuestError(400, 'OCCURRENCE_REQUIRED', 'occurrenceStart is required for recurring events');
  }
  return occ;
};

const loadOwnedEvent = async (req) => {
  const event = await findEventById(req.params.eventId);
  if (!event) throw new svc.GuestError(404, 'EVENT_NOT_FOUND', 'Event not found');
  if (!event.creatorId || event.creatorId.toString() !== req.user.id) {
    throw new svc.GuestError(403, 'NOT_AUTHORIZED', 'Not authorized for this event');
  }
  return event;
};

/** Players are addressed by sequential userId or Mongo id, like the other organiser endpoints. */
const resolvePlayer = async (userId) => {
  const user = !isNaN(userId) && parseInt(userId, 10).toString() === String(userId)
    ? await User.findByUserId(userId)
    : await User.findById(userId);
  if (!user) throw new svc.GuestError(404, 'USER_NOT_FOUND', 'User not found');
  return user;
};

const listGuestRequests = wrap(async (req, res) => {
  const event = await loadOwnedEvent(req);
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
  const skip = Math.max(parseInt(req.query.skip, 10) || 0, 0);
  const requests = await GuestAddRequest.findPendingByEvent(event._id, limit, skip);
  const users = await Promise.all(requests.map((r) => User.findById(r.userId)));
  res.status(200).json({
    success: true,
    data: {
      requests: requests.map((r, i) => ({
        ...requestView(r),
        type: 'add_guests',
        player: users[i]
          ? { userId: users[i].userId, fullName: users[i].fullName || null, profilePic: users[i].profilePic || null }
          : null,
      })),
    },
  });
});

const decideGuestRequest = (accept) => wrap(async (req, res) => {
  const event = await loadOwnedEvent(req);
  const request = await GuestAddRequest.findById(req.params.requestId);
  if (!request || !sameId(request.eventId, event._id)) {
    throw new svc.GuestError(404, 'REQUEST_NOT_FOUND', 'Request not found');
  }
  if (request.status !== 'pending') {
    throw new svc.GuestError(409, 'REQUEST_ALREADY_DECIDED', `This request is already ${request.status}`);
  }
  const player = await User.findById(request.userId);

  if (accept) {
    if (request.expiresAt && new Date(request.expiresAt) <= new Date()) {
      await GuestAddRequest.expire(request._id);
      throw new svc.GuestError(409, 'REQUEST_EXPIRED', 'This request has expired');
    }
    // Capacity is re-checked at approval. If the seats are gone the request is closed as no longer available.
    const occupied = await EventJoin.getParticipantCount(event._id, request.occurrenceStart);
    const spotsLeft = svc.maxGuestOf(event) - occupied;
    if (request.seats > spotsLeft) {
      const rejected = await GuestAddRequest.reject(request._id, req.user.id);
      if (player && rejected) {
        guestNotify.sendGuestRequestDecisionNotification({ user: player, event, request: rejected, accepted: false })
          .catch((err) => console.error('guest decision notify failed:', err.message));
      }
      throw new svc.GuestError(409, 'EVENT_FULL', `Only ${Math.max(0, spotsLeft)} spot(s) left, so this request is no longer available.`, {
        spotsInfo: { totalSpots: svc.maxGuestOf(event), spotsBooked: occupied, spotsLeft: Math.max(0, spotsLeft) },
      });
    }
  }

  const decided = accept
    ? await GuestAddRequest.accept(request._id, req.user.id)
    : await GuestAddRequest.reject(request._id, req.user.id);
  if (!decided) throw new svc.GuestError(409, 'REQUEST_ALREADY_DECIDED', 'This request was already decided');

  // A FREE add-on has no payment step, so approval adds the guests right away. A paid one is paid by the player
  // with the normal call, which re-validates capacity, price and the approved guest list.
  let added = null;
  if (accept) {
    const primary = await Booking.findPrimaryBooked(request.userId, event._id, request.occurrenceStart);
    if (!primary) {
      await GuestAddRequest.cancel(request._id);
      throw new svc.GuestError(409, 'BOOKING_NOT_ACTIVE', 'The player no longer has an active booking for this event');
    }
    added = await svc.addGuestsForFreeApproval({ request: decided, event, primary });
    if (added && added.outcome.result === 'refunded') {
      await GuestAddRequest.reject(request._id, req.user.id).catch(() => {});
      await GuestAddRequest.cancel(request._id).catch(() => {});
      throw new svc.GuestError(409, 'EVENT_FULL', 'The event filled up, so these guests could not be added.');
    }
  }

  if (player) {
    guestNotify.sendGuestRequestDecisionNotification({ user: player, event, request: decided, accepted: accept, autoAdded: !!added })
      .catch((err) => console.error('guest decision notify failed:', err.message));
  }

  const latest = (await GuestAddRequest.findById(request._id)) || decided;
  res.status(200).json({
    success: true,
    message: accept ? (added ? 'Request approved and guests added' : 'Request approved') : 'Request rejected',
    data: { request: requestView(latest), guestsAdded: !!added, ...(added ? { bookingId: added.booking.bookingId } : {}) },
  });
});

const updateGuestAsOrganiser = wrap(async (req, res) => {
  const event = await loadOwnedEvent(req);
  const owner = await resolvePlayer(req.params.userId);
  const guest = await svc.updateGuest({
    ownerUserId: owner._id,
    eventId: event._id,
    occurrenceStart: occurrenceFor(req, event),
    guestId: req.params.guestId,
    name: req.body.name,
    phone: req.body.phone !== undefined ? req.body.phone : req.body.contact,
  });
  res.status(200).json({ success: true, message: 'Guest updated', data: { guest } });
});

const removeGuestAsOrganiser = wrap(async (req, res) => {
  const event = await loadOwnedEvent(req);
  const owner = await resolvePlayer(req.params.userId);
  const result = await svc.removeGuest({
    role: 'organiser',
    actorId: req.user.id,
    ownerUserId: owner._id,
    eventId: event._id,
    occurrenceStart: occurrenceFor(req, event),
    guestId: req.params.guestId,
  });
  res.status(200).json({
    success: true,
    message: result.refund.processed ? 'Guest removed and refund initiated' : 'Guest removed',
    data: { guest: result.guest, refund: result.refund, party: result.party },
  });
});

module.exports = {
  getAddGuestsInfo,
  requestAddGuests,
  cancelAddGuestsRequest,
  addGuests,
  updateGuestAsPlayer,
  removeGuestAsPlayer,
  listGuestRequests,
  acceptGuestRequest: decideGuestRequest(true),
  rejectGuestRequest: decideGuestRequest(false),
  updateGuestAsOrganiser,
  removeGuestAsOrganiser,
};
