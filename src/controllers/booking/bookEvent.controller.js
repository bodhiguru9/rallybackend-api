const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const pricingService = require('../../services/pricing.service');
const promoRedemption = require('../../services/promoRedemption.service');
const {
  extractCodes,
  respondIfPromoError,
  buildPromoFields,
  buildPromoMetadata,
  sameCodeSet,
  supersedePendingBooking,
} = require('../../services/promoCheckout.service');
const Event = require('../../models/Event');
const EventJoin = require('../../models/EventJoin');
const User = require('../../models/User');
const stripe = require('stripe');
const { findEventById } = require('../../utils/eventHelper');
const pricingTiers = require('../../utils/pricingTiers');
const { validateAgeForEvent } = require('../../utils/ageRestriction');
const { 
  sendBookingConfirmedNotification, 
  sendHostBookingNotification,
  sendWaitlistEventFullNotification
} = require('../../services/eventNotification.service');
const Waitlist = require('../../models/Waitlist');
const { getDB } = require('../../config/database');
const { ObjectId } = require('mongodb');

// Initialize Stripe lazily
let stripeInstance = null;

const getStripeInstance = () => {
  if (!stripeInstance) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) {
      throw new Error('Stripe credentials not configured. Please set STRIPE_SECRET_KEY in environment variables.');
    }
    stripeInstance = stripe(secretKey);
  }
  return stripeInstance;
};

/**
 * @desc    Create booking and initiate Stripe payment
 * @route   POST /api/bookings/book-event/:eventId
 * @access  Private
 *
 * Flow:
 * 1. User clicks booking API
 * 2. Create pending booking
 * 3. Create Stripe payment intent
 * 4. Return booking ID and payment intent for frontend
 */
const bookEvent = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const eventId = req.params.eventId;
    // New app builds send promoCodes[]; older builds send a single promoCode (query or body)
    const promoCodesRequested = extractCodes(req);

    const requestedOccurrenceStart = req.body.occurrenceStart || req.query.occurrenceStart || null;
    const requestedOccurrenceEnd = req.body.occurrenceEnd || req.query.occurrenceEnd || null;
    const requestedTimeZone = req.body.timeZone || req.query.timeZone || null;
    const paymentMethod = req.query.paymentMethod || req.body.paymentMethod || null;

    const normalizeIso = (value) => {
      if (!value) return null;
      const d = new Date(value);
      return isNaN(d.getTime()) ? null : d.toISOString();
    };

    // Validation
    if (!eventId) {
      return res.status(400).json({
        success: false,
        error: 'Event ID is required',
      });
    }

    // Trim and validate eventId
    const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : eventId;
    if (!trimmedEventId || trimmedEventId === '') {
      return res.status(400).json({
        success: false,
        error: 'Event ID cannot be empty',
      });
    }

    // Find event
    const event = await findEventById(trimmedEventId);
    if (!event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found',
      });
    }

    // Check if registration has started
    if (event.eventRegistrationStartTime) {
      const registrationStart = new Date(event.eventRegistrationStartTime);
      if (new Date() < registrationStart) {
        return res.status(400).json({
          success: false,
          error: 'Registration has not started yet',
        });
      }
    }

    const isRecurring = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;

    if (isRecurring && !requestedOccurrenceStart) {
      return res.status(400).json({
        success: false,
        error: 'occurrenceStart is required for recurring events',
      });
    }

    const occurrenceStart = normalizeIso(requestedOccurrenceStart || event.eventDateTime);
    const occurrenceEnd = normalizeIso(requestedOccurrenceEnd || event.eventEndDateTime || null);

    if (!occurrenceStart) {
      return res.status(400).json({
        success: false,
        error: 'Invalid occurrenceStart',
      });
    }

    // Use occurrenceEnd if available, otherwise default to 1 hour after occurrenceStart
    const eventEndTimeForBooking = occurrenceEnd 
      ? new Date(occurrenceEnd) 
      : new Date(new Date(occurrenceStart).getTime() + 60 * 60 * 1000);

    if (new Date() > eventEndTimeForBooking) {
      return res.status(400).json({
        success: false,
        error: 'Cannot book an ended occurrence',
      });
    }

    // Normalize event price across old/new schemas
    const eventPrice = Number(event?.gameJoinPrice ?? event?.eventPricePerGuest ?? 0);
    let safeEventPrice = Number.isNaN(eventPrice) ? 0 : eventPrice;

    // Fetch user (used later too) and enforce age restriction before any booking/payment
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    // Fetch organiser details dynamically
    let organiserName = event.eventCreatorName || '';
    if (event.creatorId) {
      try {
        const organiser = await User.findById(event.creatorId);
        if (organiser) {
          organiserName = organiser.communityName || organiser.fullName || event.eventCreatorName || '';
        }
      } catch (err) {
        console.error('Failed to fetch organiser details for booking:', err);
      }
    }

    if (req.user.userType === 'player') {
      const ageCheck = validateAgeForEvent(user?.dob, event.eventMinAge, event.eventMaxAge);
      if (!ageCheck.allowed) {
        return res.status(400).json({
          success: false,
          error: ageCheck.message,
          code: ageCheck.code,
          age: ageCheck.age,
          eventMinAge: ageCheck.minAge,
          eventMaxAge: ageCheck.maxAge,
        });
      }
    }

    // Check if user already joined the event
    const hasJoined = await EventJoin.hasJoined(userId, event._id, occurrenceStart);
    if (hasJoined) {
      return res.status(400).json({
        success: false,
        error: 'Already joined this occurrence',
      });
    }

    // Parse guest count EARLY so it's available throughout (including the pending-booking reuse path)
    const guestsCount = parseInt(req.query.guestsCount || req.body.guestsCount || req.body.guests_count || 1, 10);
    const safeGuestsCount = isNaN(guestsCount) || guestsCount < 1 ? 1 : guestsCount;

    const guestInfo = Array.isArray(req.body.guestInfo) ? req.body.guestInfo : [];
    if (guestInfo.length > 0 && safeGuestsCount !== guestInfo.length + 1) {
      return res.status(400).json({
        success: false,
        error: `Mismatched guest info. Expected ${safeGuestsCount - 1} guests, got ${guestInfo.length}`,
      });
    }

    // Tiered event: the player books ONE tier. It must be on sale, have room for the party, and keep the
    // player within the tier's per-person limit. (Nothing is reserved here: seats are taken when payment is
    // confirmed, with the same atomic counter, so the cap can never be exceeded.)
    let selectedTier = null;
    if (pricingTiers.hasTiers(event)) {
      try {
        const occupancy = await EventJoin.getOccupancy(event._id, occurrenceStart);
        selectedTier = pricingTiers.resolveTierForBooking(
          event,
          req.body.tierId || req.query.tierId || null,
          safeGuestsCount,
          { occupancy }
        );
      } catch (tierError) {
        if (respondIfPromoError(res, tierError)) return;
        throw tierError;
      }
      safeEventPrice = selectedTier.price;
    }
    const tierFields = pricingTiers.tierSnapshot(selectedTier) || {};
    const tierJoinFields = selectedTier
      ? { tier: { tierId: selectedTier.tierId, cap: selectedTier.spots, maxPerPerson: selectedTier.maxPerPerson } }
      : {};

    // Enforce spot capacity: currentOccupied + safeGuestsCount must not exceed eventMaxGuest
    const maxGuest = event.eventMaxGuest !== undefined ? event.eventMaxGuest : (event.gameSpots || 0);
    const currentOccupied = await EventJoin.getParticipantCount(event._id, occurrenceStart);
    const availableSpots = maxGuest - currentOccupied;

    if (availableSpots <= 0) {
      return res.status(400).json({
        success: false,
        error: 'Event is full. All spots have been booked.',
        message: 'Please join the waitlist to be notified when a spot becomes available.',
        spotsInfo: { totalSpots: maxGuest, spotsBooked: currentOccupied, spotsLeft: 0, spotsFull: true },
      });
    }

    if (safeGuestsCount > availableSpots) {
      return res.status(400).json({
        success: false,
        error: `Only ${availableSpots} spot(s) available. Your party size of ${safeGuestsCount} exceeds the available spots.`,
        spotsInfo: { totalSpots: maxGuest, spotsBooked: currentOccupied, spotsLeft: availableSpots },
      });
    }

    // Ensure user has a valid Stripe customer ID before inspecting or creating PaymentIntents
    const stripeInstance = getStripeInstance();
    let customerId = user.stripeCustomerId || user.stripe_customer_id || null;
    if (customerId) {
      try {
        const customer = await stripeInstance.customers.retrieve(customerId);
        if (customer.deleted) {
          customerId = null;
        }
      } catch (e) {
        customerId = null;
      }
    }
    if (!customerId) {
      const customer = await stripeInstance.customers.create({
        email: user.email || undefined,
        name: user.fullName || undefined,
        phone: user.mobileNumber || undefined,
        metadata: {
          mongoUserId: user._id.toString(),
          userId: String(user.userId),
        },
      });
      customerId = customer.id;
      await User.updateById(userId, { stripeCustomerId: customerId });
      user.stripeCustomerId = customerId;
    }

    // Skip reuse for Apple Pay — old PaymentIntents may have setup_future_usage
    // which is incompatible with Apple Pay tokens.
    const existingPendingBooking = await Booking.findExactPendingBooking(userId, event._id, occurrenceStart, safeGuestsCount, selectedTier ? selectedTier.tierId : null);

    // The player changed their promo codes since the pending booking was created: close it and start fresh
    if (existingPendingBooking && !sameCodeSet(existingPendingBooking, promoCodesRequested)) {
      const superseded = await supersedePendingBooking(existingPendingBooking, stripeInstance);
      if (!superseded) {
        return res.status(409).json({
          success: false,
          error: 'A payment for this booking is already in progress. Please wait a moment and try again.',
          code: 'PAYMENT_IN_PROGRESS',
        });
      }
    }
    const reusablePendingBooking = existingPendingBooking && sameCodeSet(existingPendingBooking, promoCodesRequested)
      ? existingPendingBooking
      : null;

    if (reusablePendingBooking && paymentMethod !== 'apple_pay') {
      const payment = existingPendingBooking.paymentIntentId
        ? await Payment.findByStripePaymentIntentId(existingPendingBooking.paymentIntentId)
        : null;

      if (payment && payment.stripePaymentIntentId) {
        try {
          let paymentIntent = await stripeInstance.paymentIntents.retrieve(payment.stripePaymentIntentId);

          // Don't reuse PaymentIntents in terminal or non-confirmable states.
          // If the PI was previously canceled (e.g. user dismissed the sheet) or already
          // succeeded, fall through to create a fresh booking + PI.
          const reusableStatuses = ['requires_payment_method', 'requires_confirmation', 'requires_action'];
          if (!reusableStatuses.includes(paymentIntent.status)) {
            throw new Error(`PaymentIntent in non-reusable state: ${paymentIntent.status}`);
          }

          // Ensure existing PaymentIntent is attached to the user's customer ID.
          // Reusing a PaymentIntent without Customer attachment throws Stripe error when confirming with saved card.
          if (paymentIntent.customer !== customerId) {
            if (paymentIntent.status === 'requires_payment_method') {
              paymentIntent = await stripeInstance.paymentIntents.update(paymentIntent.id, {
                customer: customerId,
              });
            } else {
              throw new Error('Mismatched customer on existing PaymentIntent');
            }
          }

          const userDetails = {
            userId: user?.userId || null,
            userType: user?.userType || null,
            email: user?.email || null,
            fullName: user?.fullName || null,
            mobileNumber: user?.mobileNumber || null,
            profilePic: user?.profilePic || null,
          };

          const eventDetails = {
            eventId: event.eventId,
            eventTitle: event.eventName || null,
            eventName: event.eventName || null,
            eventCategory: Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : null,
            eventType: event.eventType || null,
            eventDateTime: event.eventDateTime,
            eventLocation: event.eventLocation,
            eventImages: event.eventImages || event.gameImages || [],
            gameJoinPrice: safeEventPrice,
          };

          const paymentDetails = {
            paymentId: payment.paymentId,
            status: payment.status || 'pending',
            originalAmount: existingPendingBooking.amount,
            discountAmount: existingPendingBooking.discountAmount,
            finalAmount: existingPendingBooking.finalAmount,
            finalAmountInCents: paymentIntent.amount,
            currency: 'aed',
            promoCode: existingPendingBooking.promoCode,
            stripePaymentIntentId: paymentIntent.id,
          };

          const stripePaymentIntent = {
            id: paymentIntent.id,
            clientSecret: paymentIntent.client_secret,
            amount: paymentIntent.amount,
            amountInDollars: (paymentIntent.amount / 100).toFixed(2),
            currency: paymentIntent.currency,
            status: paymentIntent.status,
            description: paymentIntent.description,
          };

          // Skip checkout session creation in the reuse path as well
          const stripeCheckoutSession = null;

          return res.status(200).json({
            success: true,
            message: 'Pending booking found',
            data: {
              user: userDetails,
              event: eventDetails,
              booking: {
                bookingId: existingPendingBooking.bookingId,
                status: existingPendingBooking.status,
                amount: existingPendingBooking.amount,
                discountAmount: existingPendingBooking.discountAmount,
                finalAmount: existingPendingBooking.finalAmount,
                promoCode: existingPendingBooking.promoCode,
                appliedPromos: existingPendingBooking.appliedPromos || [],
                vatAmount: existingPendingBooking.vatAmount || 0,
                rallyFundedDiscount: existingPendingBooking.rallyFundedDiscount || 0,
                organiserFundedDiscount: existingPendingBooking.organiserFundedDiscount || 0,
                occurrenceStart: existingPendingBooking.occurrenceStart || null,
                occurrenceEnd: existingPendingBooking.occurrenceEnd || null,
                createdAt: existingPendingBooking.createdAt,
              },
              occurrence: {
                occurrenceStart: existingPendingBooking.occurrenceStart || occurrenceStart,
                occurrenceEnd: existingPendingBooking.occurrenceEnd || occurrenceEnd,
              },
              payment: paymentDetails,
              paymentIntent: stripePaymentIntent,
              checkoutSession: stripeCheckoutSession,
              publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
              isFreeEvent: false,
              paymentRequired: true,
              paymentStatus: payment.status || 'pending',
            },
          });
        } catch (stripeError) {
          // Payment intent not found, continue to create new one
        }
      }
    }

    // Falling through to a fresh booking: an older pending booking's reservation must not count against the player
    if (existingPendingBooking) {
      await promoRedemption.release({ bookingId: existingPendingBooking._id }, 'superseded');
    }

    // Price comes from the server-side quote (event price x guests, promo codes, 5% VAT)
    let quoteResult;
    try {
      quoteResult = await pricingService.quoteDetailed({
        targetType: 'event',
        eventId: event._id,
        occurrenceStart,
        guestsCount: safeGuestsCount,
        tierId: selectedTier ? selectedTier.tierId : null,
        userId,
        codes: promoCodesRequested,
        excludeBookingId: existingPendingBooking ? existingPendingBooking._id : null,
      });
    } catch (quoteError) {
      if (respondIfPromoError(res, quoteError)) {
        return;
      }
      throw quoteError;
    }
    const { quote, validated, target } = quoteResult;
    const originalAmount = quote.originalAmount;
    const discountAmount = quote.discountAmount;
    const finalAmount = quote.finalAmount;
    const promoFields = buildPromoFields(quote, validated);
    const promoCodeId = promoFields.promoCodeId;
    const promoCodeString = promoFields.promoCode;

    // Optional temporary debug log
    console.log('BOOK EVENT PRICE DEBUG:', {
      eventId: event.eventId,
      gameJoinPrice: event.gameJoinPrice,
      eventPricePerGuest: event.eventPricePerGuest,
      originalAmount,
      finalAmount,
    });

    const amountInCents = Math.round(finalAmount * 100);
    const isFreeEvent = amountInCents <= 0;

    // STEP 1: Create booking first (before payment)
    const bookingData = {
      userId: userId,
      eventId: event._id,
      parentEventId: event.eventId,
      occurrenceStart: occurrenceStart,
      occurrenceEnd: occurrenceEnd,
      timeZone: requestedTimeZone,
      paymentId: null,
      paymentIntentId: null,
      status: isFreeEvent ? 'booked' : 'pending',
      amount: originalAmount,
      discountAmount: discountAmount,
      finalAmount: finalAmount,
      promoCode: promoCodeString,
      appliedPromos: promoFields.appliedPromos,
      vatAmount: promoFields.vatAmount,
      rallyFundedDiscount: promoFields.rallyFundedDiscount,
      organiserFundedDiscount: promoFields.organiserFundedDiscount,
      guestsCount: safeGuestsCount,
      guestInfo: guestInfo,
      ...tierFields,
      bookedAt: isFreeEvent ? new Date() : null,
    };

    const booking = await Booking.create(bookingData);

    // Reserve the promo use(s) for this booking (atomic; released on failure/expiry, confirmed on payment)
    let redemptions = [];
    if (validated.length > 0) {
      try {
        redemptions = await promoRedemption.reserve({
          quote,
          validated,
          target,
          userId,
          context: { bookingId: booking._id, occurrenceStart },
        });
        promoFields.appliedPromos = buildPromoFields(quote, validated, redemptions).appliedPromos;
        await getDB().collection('bookings').updateOne(
          { _id: booking._id },
          { $set: { appliedPromos: promoFields.appliedPromos } }
        );
      } catch (reserveError) {
        await Booking.updateStatus(booking.bookingId, 'failed');
        if (respondIfPromoError(res, reserveError)) {
          return;
        }
        throw reserveError;
      }
    }

    // If it's a free event, skip Stripe payment and directly add user to event
    if (isFreeEvent) {
      try {
        await EventJoin.join(userId, event._id, occurrenceStart, {
          occurrenceEnd,
          parentEventId: event.eventId,
          guestsCount: safeGuestsCount,
          guestInfo: guestInfo,
          capacityLimit: maxGuest,
          ...tierJoinFields,
        });
      } catch (joinError) {
        await promoRedemption.release({ bookingId: booking._id }, 'join_failed');
        await Booking.updateStatus(booking.bookingId, 'failed');
        const isDuplicate = joinError.code === 11000 || joinError.message === 'Already joined this occurrence';
        return res.status(400).json({
          success: false,
          error: isDuplicate ? 'Already joined this occurrence' : 'Failed to join event',
          details: joinError.message,
        });
      }

      // A 100% code: confirm the use now and keep a 0 AED payment record so reporting stays consistent (no Stripe)
      if (validated.length > 0) {
        await promoRedemption.confirm({ bookingId: booking._id });
        const freePayment = await Payment.create({
          userId,
          bookingId: booking.bookingId,
          eventId: event._id.toString(),
          parentEventId: event.eventId,
          occurrenceStart,
          occurrenceEnd,
          amount: originalAmount,
          discountAmount,
          finalAmount,
          promoCodeId,
          promoCode: promoCodeString,
          appliedPromos: promoFields.appliedPromos,
          vatAmount: promoFields.vatAmount,
          rallyFundedDiscount: promoFields.rallyFundedDiscount,
          organiserFundedDiscount: promoFields.organiserFundedDiscount,
          ...tierFields,
          stripePaymentIntentId: `free_${booking.bookingId}`, // synthetic: keeps the unique index happy; not a Stripe id
          paymentMethod: 'promo_free',
          status: 'success',
          metadata: buildPromoMetadata(quote, event.creatorId),
        });
        await promoRedemption.attach(redemptions.map((r) => r._id), { paymentId: freePayment._id });
        await Booking.updateStatus(booking.bookingId, 'booked', { paymentId: freePayment.paymentId });
      }

      const updatedBooking = await Booking.findById(booking._id);// or Booking.findByBookingId(booking.bookingId)

      let bookingConfirmationUrl = null;
      const frontendUrl = process.env.FRONTEND_URL;

      if (frontendUrl && frontendUrl.trim() !== '') {
        const backendHost = req.get('host');
        if (!frontendUrl.includes(backendHost)) {
          bookingConfirmationUrl = `${frontendUrl}/booking/confirmed?booking_id=${updatedBooking.bookingId}`;
        }
      }

      const userDetails = {
        userId: user?.userId || null,
        userType: user?.userType || null,
        email: user?.email || null,
        fullName: user?.fullName || null,
        mobileNumber: user?.mobileNumber || null,
        profilePic: user?.profilePic || null,
      };

      const eventDetails = {
        eventId: event.eventId,
        eventTitle: event.eventName || null,
        eventName: event.eventName || null,
        eventCategory: Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : null,
        eventType: event.eventType || null,
        eventDateTime: event.eventDateTime,
        eventLocation: event.eventLocation,
        eventImages: event.eventImages || event.gameImages || [],
        gameJoinPrice: safeEventPrice,
      };

      try {
        sendBookingConfirmedNotification({
          user,
          event,
          booking: updatedBooking,
        }).catch(err => console.error('Booking confirmation notification failed:', err));

        // Notify organiser
        sendHostBookingNotification({
          player: user,
          event,
          booking: updatedBooking,
        }).catch(err => console.error('Host booking notification failed:', err));
      } catch (notificationError) {
        console.error('Notification dispatch failed:', notificationError);
      }

      // Cleanup waitlist and notify remaining if event is full
      try {
        const db = getDB();
        const waitlistCollection = db.collection('waitlist');
        await waitlistCollection.deleteMany({
          userId: typeof userId === 'string' ? new ObjectId(userId) : userId,
          eventId: event._id,
          status: { $in: ['pending', 'accepted'] },
        });

        const newCurrentOccupied = await EventJoin.getParticipantCount(event._id, occurrenceStart);
        if (maxGuest - newCurrentOccupied <= 0) {
          const remainingWaitlist = await Waitlist.getEventWaitlist(event._id);
          if (remainingWaitlist && remainingWaitlist.length > 0) {
            const usersToNotify = remainingWaitlist.map(w => w.user).filter(Boolean);
            sendWaitlistEventFullNotification({
              users: usersToNotify,
              event: event
            }).catch(err => console.error('bookEvent: Waitlist full notification failed:', err));
          }
        }
      } catch (cleanupError) {
        console.error('Waitlist cleanup failed after free event join:', cleanupError);
      }

      return res.status(201).json({
        success: true,
        message: 'Free event booked successfully',
        data: {
          user: userDetails,
          event: eventDetails,
          booking: {
            bookingId: updatedBooking.bookingId,
            status: updatedBooking.status,
            amount: updatedBooking.amount,
            discountAmount: updatedBooking.discountAmount,
            finalAmount: updatedBooking.finalAmount,
            promoCode: updatedBooking.promoCode,
            appliedPromos: updatedBooking.appliedPromos || [],
            vatAmount: updatedBooking.vatAmount || 0,
            rallyFundedDiscount: updatedBooking.rallyFundedDiscount || 0,
            organiserFundedDiscount: updatedBooking.organiserFundedDiscount || 0,
            occurrenceStart: updatedBooking.occurrenceStart || occurrenceStart,
            occurrenceEnd: updatedBooking.occurrenceEnd || occurrenceEnd,
            bookedAt: updatedBooking.bookedAt,
            createdAt: updatedBooking.createdAt,
          },
          occurrence: {
            occurrenceStart,
            occurrenceEnd,
          },
          bookingConfirmationUrl,
          isFreeEvent: true,
          paymentRequired: false,
          paymentStatus: 'not_required',
        },
      });
    }

    // STEP 2: Create Stripe Payment Intent and Checkout Session (only for paid events)
    let paymentIntent;
    let checkoutSession = null;

    const metadata = {
      bookingId: booking.bookingId,
      eventId: event.eventId,
      parentEventId: event.eventId,
      occurrenceStart: occurrenceStart,
      ...(occurrenceEnd && { occurrenceEnd: occurrenceEnd }),
      eventTitle: event.eventName || '',
      eventName: event.eventName || '',
      eventCategory: Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : '',
      eventType: event.eventType || '',
      userId: String(userId),
      // Customer / Player details
      customerName: user?.fullName || '',
      mobileNumber: user?.mobileNumber || '',
      playerId: user?.userId ? String(user.userId) : '',
      playerName: user?.fullName || '',
      // Organiser details
      organiserId: event.creatorId ? String(event.creatorId) : '',
      organiserName: organiserName,
      // Party size
      GuestCount: String(safeGuestsCount),
    };

    Object.assign(metadata, buildPromoMetadata(quote, event.creatorId));

    try {
      // NOTE: Do NOT set setup_future_usage here.
      // Cards are saved independently via /api/cards endpoint.
      // Setting setup_future_usage: 'off_session' causes Stripe to strip
      // apple_pay from allowed payment_method_types, breaking Apple Pay.
      paymentIntent = await stripeInstance.paymentIntents.create({
        amount: amountInCents,
        currency: 'aed',
        customer: customerId,
        metadata: metadata,
        description: `Payment for event: ${event.eventName || ''}`,
      }, {
        idempotencyKey: booking.bookingId
      });
    } catch (stripeError) {
      await promoRedemption.release({ bookingId: booking._id }, 'payment_intent_failed');
      await Booking.updateStatus(booking.bookingId, 'failed');
      const errorMessage = stripeError.message || 'Failed to create payment intent';
      return res.status(400).json({
        success: false,
        error: errorMessage,
        details: stripeError.toString(),
      });
    }
    // Skip checkout session creation as the native app uses Payment Intents directly
    checkoutSession = null;

    // STEP 3: Create payment record
    const paymentData = {
      userId: userId,
      bookingId: booking.bookingId,
      eventId: event._id.toString(),
      parentEventId: event.eventId,
      occurrenceStart: occurrenceStart,
      occurrenceEnd: occurrenceEnd,
      amount: originalAmount,
      discountAmount: discountAmount,
      finalAmount: finalAmount,
      promoCodeId: promoCodeId,
      promoCode: promoCodeString,
      appliedPromos: promoFields.appliedPromos,
      vatAmount: promoFields.vatAmount,
      rallyFundedDiscount: promoFields.rallyFundedDiscount,
      organiserFundedDiscount: promoFields.organiserFundedDiscount,
      stripePaymentIntentId: paymentIntent.id,
      ...tierFields,
      status: 'pending',
      metadata: metadata,
    };

    const payment = await Payment.create(paymentData);

    // Link the reservation(s) to the payment and PaymentIntent so the webhook can confirm them
    if (redemptions.length > 0) {
      await promoRedemption.attach(redemptions.map((r) => r._id), {
        paymentId: payment._id,
        stripePaymentIntentId: paymentIntent.id,
      });
    }

    // STEP 4: Update booking with payment info
    await Booking.updateStatus(booking.bookingId, 'pending', {
      paymentId: payment.paymentId,
      paymentIntentId: paymentIntent.id,
    });

    const updatedBooking = await Booking.findById(booking._id);

    const userDetails = {
      userId: user?.userId || null,
      userType: user?.userType || null,
      email: user?.email || null,
      fullName: user?.fullName || null,
      mobileNumber: user?.mobileNumber || null,
      profilePic: user?.profilePic || null,
    };

    const eventDetails = {
      eventId: event.eventId,
      eventTitle: event.eventName || null,
      eventName: event.eventName || null,
      eventCategory: Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : null,
      eventType: event.eventType || null,
      eventDateTime: event.eventDateTime,
      eventLocation: event.eventLocation,
      eventImages: event.eventImages || event.gameImages || [],
      gameJoinPrice: safeEventPrice,
    };

    const paymentDetails = {
      paymentId: payment.paymentId,
      status: 'pending',
      originalAmount: originalAmount,
      discountAmount: discountAmount,
      finalAmount: finalAmount,
      finalAmountInCents: amountInCents,
      currency: 'aed',
      promoCode: promoCodeString,
      appliedPromos: promoFields.appliedPromos,
      vatAmount: promoFields.vatAmount,
      rallyFundedDiscount: promoFields.rallyFundedDiscount,
      organiserFundedDiscount: promoFields.organiserFundedDiscount,
      stripePaymentIntentId: paymentIntent.id,
    };

    const stripePaymentIntent = {
      id: paymentIntent.id,
      clientSecret: paymentIntent.client_secret,
      amount: paymentIntent.amount,
      amountInDollars: (paymentIntent.amount / 100).toFixed(2),
      currency: paymentIntent.currency,
      status: paymentIntent.status,
      description: paymentIntent.description,
    };

    const stripeCheckoutSession = checkoutSession
      ? {
        id: checkoutSession.id,
        url: checkoutSession.url,
        successUrl: checkoutSession.success_url,
        cancelUrl: checkoutSession.cancel_url,
      }
      : null;

    return res.status(201).json({
      success: true,
      message: 'Booking created. Please complete payment.',
      data: {
        user: userDetails,
        event: eventDetails,
        booking: {
          bookingId: updatedBooking.bookingId,
          status: updatedBooking.status,
          amount: updatedBooking.amount,
          discountAmount: updatedBooking.discountAmount,
          finalAmount: updatedBooking.finalAmount,
          promoCode: updatedBooking.promoCode,
          appliedPromos: updatedBooking.appliedPromos || [],
          vatAmount: updatedBooking.vatAmount || 0,
          rallyFundedDiscount: updatedBooking.rallyFundedDiscount || 0,
          organiserFundedDiscount: updatedBooking.organiserFundedDiscount || 0,
          occurrenceStart: updatedBooking.occurrenceStart || occurrenceStart,
          occurrenceEnd: updatedBooking.occurrenceEnd || occurrenceEnd,
          createdAt: updatedBooking.createdAt,
        },
        occurrence: {
          occurrenceStart,
          occurrenceEnd,
        },
        payment: paymentDetails,
        paymentIntent: stripePaymentIntent,
        checkoutSession: stripeCheckoutSession,
        publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
        isFreeEvent: false,
        paymentRequired: true,
        paymentStatus: 'pending',
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = bookEvent;