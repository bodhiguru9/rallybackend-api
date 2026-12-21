const stripe = require('stripe');
const Payment = require('../../models/Payment');
const pricingService = require('../../services/pricing.service');
const pricingTiers = require('../../utils/pricingTiers');
const promoRedemption = require('../../services/promoRedemption.service');
const {
  extractCodes,
  respondIfPromoError,
  buildPromoFields,
  buildPromoMetadata,
  confirmPromoForPayment,
  ensurePromoConfirmed,
  promoFieldsFromPayment,
} = require('../../services/promoCheckout.service');
const Event = require('../../models/Event');
const Booking = require('../../models/Booking');
const EventJoin = require('../../models/EventJoin');
const User = require('../../models/User');
const Notification = require('../../models/Notification');
const { findEventById } = require('../../utils/eventHelper');
const { validateAgeForEvent } = require('../../utils/ageRestriction');
const addGuestsService = require('../../services/addGuests.service');
const EventJoinRequest = require('../../models/EventJoinRequest');
const { getDB } = require('../../config/database');
const { ObjectId } = require('mongodb');

// Initialize Stripe lazily (only when needed)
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
 * @desc    Create Stripe Payment Intent for event payment
 * @route   POST /api/payments/create-order
 * @access  Private
 */
const createPaymentOrder = async (req, res, next) => {
  try {
    // Support both camelCase and snake_case field names
    const eventId = req.body.eventId || req.body.event_id;
    const promoCodesRequested = extractCodes(req); // promoCodes[] (new) or promoCode / promo_code (legacy)
    const userId = req.user.id;

    // Better validation with detailed error message
    if (!eventId) {
      return res.status(400).json({
        success: false,
        error: 'Event ID is required',
        message: 'Please provide eventId or event_id in the request body',
        receivedBody: {
          eventId: req.body.eventId,
          event_id: req.body.event_id,
          promoCode: req.body.promoCode,
          promo_code: req.body.promo_code,
        },
      });
    }

    // Trim and validate eventId is not empty string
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

    // Age restriction check (players only) - block payment creation if not eligible
    if (req.user.userType === 'player') {
      const user = await User.findById(userId);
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

    // Get guests count (default to 1)
    const guestsCount = parseInt(req.body.guestsCount || req.body.guests_count || 1, 10);
    const safeGuestsCount = isNaN(guestsCount) || guestsCount < 1 ? 1 : guestsCount;

    // Price comes from the server-side quote (event price x guests, promo codes, 5% VAT)
    let quoteResult;
    try {
      quoteResult = await pricingService.quoteDetailed({
        targetType: 'event',
        eventId: event._id,
        occurrenceStart: req.body.occurrenceStart || null,
        guestsCount: safeGuestsCount,
        tierId: req.body.tierId || null,
        userId,
        codes: promoCodesRequested,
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

    // Convert amount to cents (Stripe uses smallest currency unit)
    const amountInCents = Math.round(finalAmount * 100);

    if (amountInCents <= 0) {
      return res.status(400).json({
        success: false,
        error: 'Invalid payment amount',
      });
    }

    // Private event: only allow payment if organiser has accepted the request
    const isPrivate = event.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event.visibility === 'private');
    if (isPrivate && req.user.userType === 'player') {
      const active = await EventJoinRequest.findActiveByUserAndEvent(userId, event._id);
      const accepted = active && active.status === 'accepted';

      if (!accepted) {
        // Also support full-event flow via waitlist accepted status (if implemented later)
        const db = getDB();
        const waitlistCollection = db.collection('waitlist');
        const waitlistAccepted = await waitlistCollection.findOne({
          userId: new ObjectId(userId),
          eventId: event._id,
          status: 'accepted',
        });

        if (!waitlistAccepted) {
          return res.status(403).json({
            success: false,
            error: 'Your request is not accepted yet',
            message: 'Organiser must accept your request before you can pay and join this private event.',
          });
        }
      }
    }

    // Fetch user details for metadata (may already be fetched above for age check)
    const paymentUser = await User.findById(userId);

    // Fetch organiser details dynamically
    let organiser = null;
    let organiserName = event.eventCreatorName || '';
    if (event.creatorId) {
      try {
        organiser = await User.findById(event.creatorId);
        if (organiser) {
          organiserName = organiser.communityName || organiser.fullName || event.eventCreatorName || '';
        }
      } catch (err) {
        console.error('Failed to fetch organiser details for payment order:', err);
      }
    }
    let organiserId = event.creatorId ? String(event.creatorId) : '';

    // Ensure user has a valid Stripe customer ID before creating PaymentIntent
    const stripeInstance = getStripeInstance();
    let customerId = paymentUser?.stripeCustomerId || paymentUser?.stripe_customer_id || null;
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
    if (!customerId && paymentUser) {
      const customer = await stripeInstance.customers.create({
        email: paymentUser.email || undefined,
        name: paymentUser.fullName || undefined,
        phone: paymentUser.mobileNumber || undefined,
        metadata: {
          mongoUserId: paymentUser._id.toString(),
          userId: String(paymentUser.userId),
        },
      });
      customerId = customer.id;
      await User.updateById(userId, { stripeCustomerId: customerId });
      paymentUser.stripeCustomerId = customerId;
    }

    // Reserve the promo use(s); linked to the payment below, released if the PaymentIntent can't be created
    let redemptions = [];
    if (validated.length > 0) {
      try {
        redemptions = await promoRedemption.reserve({ quote, validated, target, userId, context: {} });
      } catch (reserveError) {
        if (respondIfPromoError(res, reserveError)) {
          return;
        }
        throw reserveError;
      }
    }

    let paymentIntent;
    try {
      paymentIntent = await stripeInstance.paymentIntents.create({
        amount: amountInCents,
        currency: 'aed', // Change to your preferred currency (usd, eur, inr, etc.)
        customer: customerId || undefined,
        metadata: {
          eventId: event.eventId,
          eventTitle: event.eventName || '',
          eventName: event.eventName || '',
          eventCategory: Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : '',
          eventType: event.eventType || '',
          userId: userId,
          promoCode: 'none',
          ...buildPromoMetadata(quote, event.creatorId),
          // Customer / Player details
          customerName: paymentUser?.fullName || '',
          mobileNumber: paymentUser?.mobileNumber || '',
          playerId: paymentUser?.userId ? String(paymentUser.userId) : '',
          playerName: paymentUser?.fullName || '',
          // Organiser details
          organiserId: organiserId,
          organiserName: organiserName,
          // Party size
          partySize: String(safeGuestsCount),
        },
        description: `Payment for event: ${event.eventName || ''}`,
      });
    } catch (piError) {
      await promoRedemption.release({ redemptionIds: redemptions.map((r) => r._id) }, 'payment_intent_failed');
      throw piError;
    }

    // Create payment record
    const paymentData = {
      userId: userId,
      eventId: event._id.toString(),
      amount: originalAmount,
      discountAmount: discountAmount,
      finalAmount: finalAmount,
      promoCodeId: promoCodeId,
      promoCode: promoCodeString,
      appliedPromos: buildPromoFields(quote, validated, redemptions).appliedPromos,
      vatAmount: promoFields.vatAmount,
      rallyFundedDiscount: promoFields.rallyFundedDiscount,
      organiserFundedDiscount: promoFields.organiserFundedDiscount,
      stripePaymentIntentId: paymentIntent.id,
      ...(pricingTiers.tierSnapshot(target.tier) || {}),
      status: 'pending',
    };

    const payment = await Payment.create(paymentData);

    if (redemptions.length > 0) {
      await promoRedemption.attach(redemptions.map((r) => r._id), {
        paymentId: payment._id,
        stripePaymentIntentId: paymentIntent.id,
      });
    }

    res.status(200).json({
      success: true,
      message: 'Payment intent created successfully',
      data: {
        paymentIntent: {
          id: paymentIntent.id,
          clientSecret: paymentIntent.client_secret,
          amount: paymentIntent.amount,
          currency: paymentIntent.currency,
          status: paymentIntent.status,
        },
        payment: {
          paymentId: payment.paymentId,
          originalAmount: originalAmount,
          discountAmount: discountAmount,
          finalAmount: finalAmount,
          promoCode: promoCodeString,
          appliedPromos: payment.appliedPromos,
          vatAmount: promoFields.vatAmount,
          rallyFundedDiscount: promoFields.rallyFundedDiscount,
          organiserFundedDiscount: promoFields.organiserFundedDiscount,
        },
        publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      },
    });
  } catch (error) {
    if (error.type && error.type.startsWith('Stripe')) {
      // Stripe error
      return res.status(400).json({
        success: false,
        error: error.message || 'Payment intent creation failed',
      });
    }
    next(error);
  }
};

/**
 * @desc    Verify Stripe payment
 * @route   POST /api/payments/verify
 * @access  Private
 */
const { 
  sendBookingConfirmedNotification,
  sendHostBookingNotification
} = require('../../services/eventNotification.service');
/**
 * verifyPayment response for a payment that paid for guests added after booking.
 * What happened is decided from the add-on booking itself, never from "the payment succeeded": a payment can be
 * received and still refunded (the event filled up first), and the player must not be told guests were added.
 */
const respondAddOnVerified = async (res, payment, addonBooking) => {
  const updatedPayment = await Payment.findById(payment.paymentId || payment._id);
  const fresh = await Booking.findById(addonBooking._id);
  const status = fresh ? fresh.status : 'failed';
  const result = status === 'booked' ? 'confirmed' : status === 'pending' ? 'pending' : 'refunded';
  const message = {
    confirmed: 'Payment verified and guests added successfully',
    pending: 'Payment received. Your guests are being added.',
    refunded: 'Payment received but the guests could not be added, so it was refunded automatically',
  }[result];
  return res.status(200).json({
    success: true,
    verified: true,
    message,
    data: {
      payment: {
        paymentId: updatedPayment?.paymentId || payment.paymentId,
        status: updatedPayment?.status || payment.status,
        amount: updatedPayment?.amount ?? payment.amount,
        discountAmount: updatedPayment?.discountAmount ?? payment.discountAmount,
        finalAmount: updatedPayment?.finalAmount ?? payment.finalAmount,
        promoCode: updatedPayment?.promoCode ?? payment.promoCode,
        stripePaymentIntentId: payment.stripePaymentIntentId,
      },
      booking: fresh ? {
        bookingId: fresh.bookingId,
        kind: 'addon',
        parentBookingId: addonBooking.parentBookingId ? String(addonBooking.parentBookingId) : null,
        seats: fresh.addedSeats,
        occurrenceStart: fresh.occurrenceStart || null,
        occurrenceEnd: fresh.occurrenceEnd || null,
        status: fresh.status,
        bookedAt: fresh.bookedAt,
      } : null,
      addOn: { result },
    },
  });
};

const verifyPayment = async (req, res, next) => {
  try {
    const { payment_intent_id } = req.body;

    if (!payment_intent_id) {
      return res.status(400).json({
        success: false,
        error: 'Payment intent ID is required',
      });
    }

    // Find payment record
    const payment = await Payment.findByStripePaymentIntentId(payment_intent_id);
    if (!payment) {
      return res.status(404).json({
        success: false,
        error: 'Payment record not found',
      });
    }

    // Helper function to activate package purchase and send notifications idempotently
    const activatePackagePurchase = async (currentPayment) => {
      const PackagePurchase = require('../../models/PackagePurchase');
      const Package = require('../../models/Package');
      const db = getDB();

      const pkg = await Package.findById(currentPayment.packageId);
      if (!pkg) {
        console.error(`activatePackagePurchase: Package not found: ${currentPayment.packageId}`);
        return null;
      }

      let purchase = currentPayment.purchaseId ? await PackagePurchase.findById(currentPayment.purchaseId) : null;
      if (!purchase) {
        const purchasesCollection = db.collection('packagePurchases');
        const existing = await purchasesCollection.findOne({
          userId: currentPayment.userId,
          packageId: pkg._id,
          createdAt: { $gte: new Date(currentPayment.createdAt ? new Date(currentPayment.createdAt).getTime() - 120000 : Date.now() - 120000) },
        });

        if (existing) {
          purchase = existing;
        } else {
          purchase = await PackagePurchase.create({
            userId: currentPayment.userId,
            packageId: pkg._id,
            organiserId: pkg.organiserId,
            validityMonths: pkg.validityMonths || 1,
            maxEvents: (pkg.maxEvents !== undefined && pkg.maxEvents !== null) ? pkg.maxEvents : 0,
            ...promoFieldsFromPayment(currentPayment),
          });
        }
        await promoRedemption.linkPackagePurchase(currentPayment.stripePaymentIntentId, purchase._id);

        const query = currentPayment._id ? { _id: currentPayment._id } : { paymentId: currentPayment.paymentId };
        await db.collection('payments').updateOne(
          query,
          { $set: { purchaseId: purchase._id, status: 'success', updatedAt: new Date() } }
        );

        // Send notifications (in-app + FCM push) to organiser & player
        try {
          const { notifyOnPackagePurchase } = require('../../services/packageNotification.service');
          notifyOnPackagePurchase({
            buyerId: currentPayment.userId,
            organiserId: pkg.organiserId,
            package: pkg,
            purchase,
          }).catch((notifErr) => {
            console.error('activatePackagePurchase: Error creating package notifications:', notifErr.message);
          });
        } catch (notifErr) {
          console.error('activatePackagePurchase: Error creating package notifications:', notifErr.message);
        }
      }

      return { purchase, pkg };
    };

    // If payment is already successful (e.g., processed by webhook), return early
    // to avoid duplicate database updates and duplicate notifications.
    if (payment.status === 'success') {
      await ensurePromoConfirmed(payment);
      if (payment.kind === 'addon') {
        const addon = await Booking.findByPaymentIntentId(payment_intent_id);
        if (addon && addon.kind === 'addon') {
          // heal a claim winner that crashed before adding the seats (idempotent)
          if (addon.status === 'pending') await addGuestsService.confirmAddOn(addon._id);
          return respondAddOnVerified(res, payment, addon);
        }
      }
      if (payment.type === 'package' || payment.packageId) {
        const result = await activatePackagePurchase(payment);
        const updatedPayment = await Payment.findById(payment.paymentId || payment._id);
        return res.status(200).json({
          success: true,
          verified: true,
          message: 'Package payment verified and activated successfully',
          data: {
            payment: {
              paymentId: updatedPayment?.paymentId || payment.paymentId,
              status: 'success',
              amount: updatedPayment?.amount || payment.amount,
              finalAmount: updatedPayment?.finalAmount || payment.finalAmount,
            },
            purchase: result?.purchase ? {
              purchaseId: result.purchase._id.toString(),
              packageId: result.pkg?.packageId,
              packageName: result.pkg?.packageName,
              expiryDate: result.purchase.expiryDate,
            } : null,
          },
        });
      }

      let booking = null;
      let eventForResponse = null;
      
      try {
        const existingBooking = await Booking.findByPaymentIntentId(payment_intent_id);
        if (existingBooking) {
          booking = existingBooking;
          eventForResponse = await findEventById(booking.eventId);
        }
      } catch (err) {
        console.error('Error fetching booking for already successful payment:', err);
      }

      const responseData = {
        payment: {
          paymentId: payment.paymentId,
          status: payment.status,
          amount: payment.amount,
          discountAmount: payment.discountAmount,
          finalAmount: payment.finalAmount,
          promoCode: payment.promoCode,
          stripePaymentIntentId: payment.stripePaymentIntentId,
          stripePaymentId: payment.stripePaymentId,
          createdAt: payment.createdAt,
        },
      };

      if (booking) {
        responseData.booking = {
          bookingId: booking.bookingId,
          eventId: eventForResponse ? eventForResponse.eventId : null,
          eventTitle: eventForResponse ? (eventForResponse.eventName || null) : null,
          eventName: eventForResponse ? (eventForResponse.eventName || null) : null,
          eventCategory: eventForResponse && Array.isArray(eventForResponse.eventSports) && eventForResponse.eventSports.length > 0 ? eventForResponse.eventSports[0] : null,
          eventType: eventForResponse ? (eventForResponse.eventType || null) : null,
          occurrenceStart: booking.occurrenceStart || null,
          occurrenceEnd: booking.occurrenceEnd || null,
          status: booking.status,
          bookedAt: booking.bookedAt,
        };
      }

      return res.status(200).json({
        success: true,
        message: 'Payment verified and event booked successfully',
        data: responseData,
      });
    }

    // Verify with Stripe API
    try {
      const stripeInstance = getStripeInstance();
      const paymentIntent = await stripeInstance.paymentIntents.retrieve(payment_intent_id);

      if (paymentIntent.status === 'succeeded') {
        // Atomically claim this payment as 'success'. If the webhook already
        // processed it, claimSuccess returns null and we skip all side effects
        // (promo increment, EventJoin, notifications) to avoid duplicates.
        const claimed = await Payment.claimSuccess(
          payment.paymentId || payment._id,
          paymentIntent.id,
          paymentIntent.payment_method
        );

        if (!claimed) {
          // Already processed by webhook — return the existing success state
          console.log(`⚠️ [DUPLICATE IGNORED] Verify ignored for PI: ${payment_intent_id} (already claimed by webhook)`);
          await ensurePromoConfirmed(payment);

          if (payment.kind === 'addon') {
            const addon = await Booking.findByPaymentIntentId(payment_intent_id);
            if (addon && addon.kind === 'addon') {
              if (addon.status === 'pending') await addGuestsService.confirmAddOn(addon._id);
              return respondAddOnVerified(res, payment, addon);
            }
          }

          if (payment.type === 'package' || payment.packageId) {
            const result = await activatePackagePurchase(payment);
            const updatedPayment = await Payment.findById(payment.paymentId || payment._id);
            return res.status(200).json({
              success: true,
              verified: true,
              message: 'Package payment verified and activated successfully',
              data: {
                payment: {
                  paymentId: updatedPayment?.paymentId || payment.paymentId,
                  status: 'success',
                  amount: updatedPayment?.amount || payment.amount,
                  finalAmount: updatedPayment?.finalAmount || payment.finalAmount,
                },
                purchase: result?.purchase ? {
                  purchaseId: result.purchase._id.toString(),
                  packageId: result.pkg?.packageId,
                  packageName: result.pkg?.packageName,
                  expiryDate: result.purchase.expiryDate,
                } : null,
              },
            });
          }

          const existingBooking = await Booking.findByPaymentIntentId(payment_intent_id);
          const updatedPayment = await Payment.findById(payment.paymentId || payment._id);
          return res.status(200).json({
            success: true,
            verified: true,
            message: 'Payment already verified',
            data: {
              payment: {
                paymentId: updatedPayment?.paymentId,
                status: updatedPayment?.status || 'success',
              },
              booking: existingBooking ? {
                bookingId: existingBooking.bookingId,
                status: existingBooking.status,
              } : null,
            },
          });
        }

        console.log(`✅ [PAYMENT CLAIMED] By VERIFY — PI: ${payment_intent_id}, PaymentID: ${payment.paymentId || payment._id}`);

        // Check if this payment is for a package
        if (payment.type === 'package' || payment.packageId) {
          const result = await activatePackagePurchase(payment);
          const updatedPayment = await Payment.findById(payment.paymentId || payment._id);
          return res.status(200).json({
            success: true,
            verified: true,
            message: 'Package payment verified and activated successfully',
            data: {
              payment: {
                paymentId: updatedPayment?.paymentId,
                status: 'success',
                amount: updatedPayment?.amount,
                finalAmount: updatedPayment?.finalAmount,
              },
              purchase: result?.purchase ? {
                purchaseId: result.purchase._id.toString(),
                packageId: result.pkg?.packageId,
                packageName: result.pkg?.packageName,
                expiryDate: result.purchase.expiryDate,
              } : null,
            },
          });
        }

        // Confirm promo redemption(s) (safe: only the claimSuccess winner reaches here)
        await confirmPromoForPayment(payment, paymentIntent.id);

        // Guests added after booking: add seats to the player's existing join (EventJoin.join would throw
        // "Already joined" here and leave the paid booking pending).
        const addonBooking = await Booking.findByPaymentIntentId(payment_intent_id);
        if (addonBooking && addonBooking.kind === 'addon') {
          await addGuestsService.confirmAddOn(addonBooking._id);
          return respondAddOnVerified(res, payment, addonBooking);
        }

        // Flag to prevent sending notifications if booking was already confirmed
        let isNewlyBooked = false;

        // Update booking status from pending to booked if payment is successful
        let booking = null;
        try {
          // Find booking by payment intent ID
          const existingBooking = await Booking.findByPaymentIntentId(payment_intent_id);
          
          if (existingBooking) {
            if (existingBooking.status === 'pending') {
              const eventDoc = await findEventById(existingBooking.eventId);
              const maxGuest = eventDoc?.eventMaxGuest !== undefined ? eventDoc.eventMaxGuest : (eventDoc?.gameSpots || 0);

              try {
                await EventJoin.join(
                  payment.userId,
                  existingBooking.eventId,
                  existingBooking.occurrenceStart,
                  {
                    occurrenceEnd: existingBooking.occurrenceEnd || null,
                    parentEventId: existingBooking.parentEventId || eventDoc?.eventId || null,
                    guestsCount: existingBooking.guestsCount || 1,
                    guestInfo: existingBooking.guestInfo || [],
                    capacityLimit: maxGuest,
                    ...pricingTiers.tierJoinOption(eventDoc, existingBooking),
                  }
                );

                isNewlyBooked = true;
                await Booking.updateStatus(existingBooking.bookingId, 'booked', {
                  bookedAt: new Date(),
                });

                // Cleanup requests and waitlist records after successful join
                try {
                  const isPrivate = eventDoc?.IsPrivateEvent !== undefined ? eventDoc.IsPrivateEvent : (eventDoc?.visibility === 'private');
                  if (isPrivate) {
                    await EventJoinRequest.deleteActiveByUserAndEvent(payment.userId, existingBooking.eventId);
                  }
                  
                  const db = getDB();
                  const waitlistCollection = db.collection('waitlist');
                  await waitlistCollection.deleteMany({
                    userId: typeof payment.userId === 'string' ? new ObjectId(payment.userId) : payment.userId,
                    eventId: typeof existingBooking.eventId === 'string' ? new ObjectId(existingBooking.eventId) : existingBooking.eventId,
                    status: { $in: ['pending', 'accepted'] },
                  });
                } catch (cleanupErr) {
                  console.error('Error cleaning up private request after payment:', cleanupErr);
                }
              } catch (joinError) {
                if (joinError.code === 'EVENT_FULL') {
                  await Booking.updateStatus(existingBooking.bookingId, 'failed');
                  try {
                    const stripeClient = getStripeInstance();
                    const refund = await stripeClient.refunds.create({
                      payment_intent: payment_intent_id,
                    });
                    await Payment.markRefunded(payment.paymentId || payment._id, {
                      refundId: refund.id,
                      refundStatus: refund.status || 'succeeded',
                      refundAmount: payment.finalAmount || payment.amount || 0,
                      refundedAt: new Date(),
                      refundReason: 'Event filled up before payment completed',
                    });
                    await Notification.create(
                      payment.userId,
                      'refund_initiated',
                      'Refund Initiated (Event Full)',
                      `Your payment was successful, but "${eventDoc?.eventName || 'the event'}" reached full capacity before completion. We have automatically refunded your payment.`,
                      {
                        eventId: existingBooking.eventId,
                        bookingId: existingBooking.bookingId || existingBooking._id,
                        refundAmount: payment.finalAmount || payment.amount || 0,
                        eventName: eventDoc?.eventName,
                      }
                    );
                  } catch (refundError) {
                    console.error('verifyPayment: Failed to auto-refund overbooked payment:', refundError.message);
                  }
                } else if (joinError.message !== 'Already joined this occurrence') {
                  console.error('verifyPayment: Error joining event:', joinError);
                }
              }
            }
            
            // Get updated booking
            booking = await Booking.findById(existingBooking.bookingId);
          } else {
            // If no booking exists, create one (backward compatibility)
            const event = await findEventById(payment.eventId);
            if (event) {
              // Guard: check if a booking already exists for this payment before creating
              const existingBookingForPayment = await Booking.findByPaymentId(payment.paymentId);
              const hasJoined = await EventJoin.hasJoined(
                payment.userId,
                event._id,
                payment.occurrenceStart || null
              );
              if (!hasJoined && !existingBookingForPayment) {
                isNewlyBooked = true;
                // Removed redundant age check and auto-refund
                const bookingData = {
                  userId: payment.userId,
                  eventId: event._id,
                  parentEventId: payment.parentEventId || event.eventId || null,
                  occurrenceStart: payment.occurrenceStart || null,
                  occurrenceEnd: payment.occurrenceEnd || null,
                  paymentId: payment.paymentId,
                  paymentIntentId: payment_intent_id,
                  status: 'booked',
                  amount: payment.amount,
                  discountAmount: payment.discountAmount,
                  finalAmount: payment.finalAmount,
                  promoCode: payment.promoCode,
                  ...(payment.tierId ? { tierId: payment.tierId, tierName: payment.tierName || null, unitPrice: payment.unitPrice !== undefined ? payment.unitPrice : null } : {}),
                  bookedAt: new Date(),
                };

                booking = await Booking.create(bookingData);
                const fallbackMaxGuest = event?.eventMaxGuest !== undefined ? event.eventMaxGuest : (event?.gameSpots || 0);
                try {
                  await EventJoin.join(
                    payment.userId,
                    event._id,
                    payment.occurrenceStart || null,
                    {
                      occurrenceEnd: payment.occurrenceEnd || null,
                      parentEventId: payment.parentEventId || event.eventId || null,
                      guestsCount: bookingData.guestsCount || 1,
                      guestInfo: bookingData.guestInfo || [],
                      capacityLimit: fallbackMaxGuest,
                      ...pricingTiers.tierJoinOption(event, bookingData),
                    }
                  );

                  isNewlyBooked = true;

                  // Cleanup requests and waitlist records after successful join
                  try {
                    const isPrivate = event?.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event?.visibility === 'private');
                    if (isPrivate) {
                      await EventJoinRequest.deleteActiveByUserAndEvent(payment.userId, event._id);
                    }
                    
                    const db = getDB();
                    const waitlistCollection = db.collection('waitlist');
                    await waitlistCollection.deleteMany({
                      userId: typeof payment.userId === 'string' ? new ObjectId(payment.userId) : payment.userId,
                      eventId: event._id,
                      occurrenceStart: payment.occurrenceStart || null,
                      status: { $in: ['pending', 'accepted'] },
                    });
                  } catch (cleanupErr) {
                    console.error('Error cleaning up private request after payment:', cleanupErr);
                  }
                } catch (joinError) {
                  if (joinError.code === 'EVENT_FULL') {
                    await Booking.updateStatus(booking.bookingId || booking._id, 'failed');
                    try {
                      const stripeClient = getStripeInstance();
                      const refund = await stripeClient.refunds.create({
                        payment_intent: payment_intent_id,
                      });
                      await Payment.markRefunded(payment.paymentId || payment._id, {
                        refundId: refund.id,
                        refundStatus: refund.status || 'succeeded',
                        refundAmount: payment.finalAmount || payment.amount || 0,
                        refundedAt: new Date(),
                        refundReason: 'Event filled up before payment completed',
                      });
                      await Notification.create(
                        payment.userId,
                        'refund_initiated',
                        'Refund Initiated (Event Full)',
                        `Your payment was successful, but "${event?.eventName || 'the event'}" reached full capacity before completion. We have automatically refunded your payment.`,
                        {
                          eventId: event._id,
                          bookingId: booking.bookingId || booking._id,
                          refundAmount: payment.finalAmount || payment.amount || 0,
                          eventName: event?.eventName,
                        }
                      );
                    } catch (refundError) {
                      console.error('verifyPayment: Failed to auto-refund overbooked payment (fallback):', refundError.message);
                    }
                  } else if (joinError.message !== 'Already joined this occurrence') {
                    console.error('verifyPayment: Error joining event (fallback):', joinError);
                  }
                }
              }
            }
          }
        } catch (bookingError) {
          // Log error but don't fail the payment verification
          console.error('Error updating booking after payment:', bookingError);
        }

        // Get updated payment record
        const updatedPayment = await Payment.findById(payment.paymentId || payment._id);

        const responseData = {
          payment: {
            paymentId: updatedPayment.paymentId,
            status: updatedPayment.status,
            amount: updatedPayment.amount,
            discountAmount: updatedPayment.discountAmount,
            finalAmount: updatedPayment.finalAmount,
            promoCode: updatedPayment.promoCode,
            stripePaymentIntentId: updatedPayment.stripePaymentIntentId,
            stripePaymentId: updatedPayment.stripePaymentId,
            createdAt: updatedPayment.createdAt,
          },
        };

        // Add booking info if created
        if (booking) {
          const event = await findEventById(booking.eventId);
          responseData.booking = {
            bookingId: booking.bookingId,
            eventId: event ? event.eventId : null,
            eventTitle: event ? (event.eventName || null) : null,
            eventName: event ? (event.eventName || null) : null,
            eventCategory: event && Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : null,
            eventType: event ? (event.eventType || null) : null,
            occurrenceStart: booking.occurrenceStart || null,
            occurrenceEnd: booking.occurrenceEnd || null,
            status: booking.status,
            bookedAt: booking.bookedAt,
          };
        }

        // Fire-and-forget notifications — do NOT await.
        // Blocking on Twilio calls here caused the frontend to timeout,
        // triggering the Apple Pay catch block to cancel confirmed bookings.
        if (booking && isNewlyBooked) {
          try {
            // Do not await the DB lookups so the response returns immediately
            User.findById(payment.userId).then(user => {
              findEventById(booking.eventId).then(eventForNotification => {
                if (user && eventForNotification) {
                  sendBookingConfirmedNotification({
                    user,
                    event: eventForNotification,
                    booking,
                  }).catch(err => console.error('Booking confirmation notification failed:', err));

                  sendHostBookingNotification({
                    player: user,
                    event: eventForNotification,
                    booking,
                  }).catch(err => console.error('Host booking notification failed:', err));
                }
              }).catch(err => console.error('Error finding event for notification:', err));
            }).catch(err => console.error('Error finding user for notification:', err));
          } catch (notificationError) {
            console.error('Paid booking notification setup failed:', notificationError);
          }
        }


        res.status(200).json({
          success: true,
          message: booking ? 'Payment verified and event booked successfully' : 'Payment verified successfully',
          data: responseData,
        });
      } else if (paymentIntent.status === 'requires_payment_method' || 
                 paymentIntent.status === 'canceled' ||
                 paymentIntent.status === 'requires_capture') {
        // Update payment status based on Stripe status
        const status = paymentIntent.status === 'canceled' ? 'failed' : 'pending';
        await Payment.updateStatus(payment.paymentId || payment._id, status);

        // Update booking status if exists (keep as pending or mark as cancelled)
        try {
          const existingBooking = await Booking.findByPaymentIntentId(payment_intent_id);
          if (existingBooking && existingBooking.status === 'pending') {
            // Keep booking as pending if payment was cancelled
            // Don't change status, let user retry payment
          }
        } catch (bookingError) {
          console.error('Error updating booking status:', bookingError);
        }

        return res.status(400).json({
          success: false,
          error: 'Payment not completed',
          status: paymentIntent.status,
        });
      } else {
        // Payment is still processing
        return res.status(200).json({
          success: true,
          message: 'Payment is processing',
          data: {
            payment: {
              paymentId: payment.paymentId,
              status: 'pending',
              stripeStatus: paymentIntent.status,
            },
          },
        });
      }
    } catch (stripeError) {
      // Update payment status to failed
      await Payment.updateStatus(payment.paymentId || payment._id, 'failed');

      return res.status(400).json({
        success: false,
        error: 'Payment verification failed',
        details: stripeError.message,
      });
    }
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get payment history for user
 * @route   GET /api/payments/history?userId=xxx&limit=50&skip=0
 * @access  Private
 * 
 * Query Parameters:
 * - userId: (optional) User ID to get payments for. If not provided, uses logged-in user's ID.
 *            If provided, must be the logged-in user or admin/organiser can view others' payments.
 * - limit: (optional) Number of results per page (default: 50)
 * - skip: (optional) Number of results to skip (default: 0)
 */
const getPaymentHistory = async (req, res, next) => {
  try {
    // Get logged-in user's sequential userId (from req.user.userId set by auth middleware)
    const loggedInUserId = req.user.userId; // Sequential userId (1, 2, 3, etc.)
    const { userId: queryUserId, limit, skip } = req.query;

    // Use query userId if provided, otherwise use logged-in user's sequential userId
    let targetUserId = queryUserId ? parseInt(queryUserId) : loggedInUserId;

    // If query userId is provided and different from logged-in user, 
    // verify user has permission
    if (queryUserId && parseInt(queryUserId) !== loggedInUserId) {
      // Check if user is organiser (they can view other users' payments)
      if (req.user.userType !== 'organiser') {
        return res.status(403).json({
          success: false,
          error: 'Not authorized to view other users\' payment history',
          message: 'Only organisers can view other users\' payment history',
        });
      }
    }

    // Validate targetUserId
    if (!targetUserId || isNaN(targetUserId)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid user ID',
        message: 'Please provide a valid sequential userId (1, 2, 3, etc.)',
      });
    }

    const limitNum = parseInt(limit) || 50;
    const skipNum = parseInt(skip) || 0;

    // findByUser now accepts sequential userId
    const payments = await Payment.findByUser(targetUserId, limitNum, skipNum);

    // Get event details for each payment
    const paymentsWithDetails = await Promise.all(
      payments.map(async (payment) => {
        const event = await Event.findById(payment.eventId);
        return {
          paymentId: payment.paymentId,
          eventId: event ? event.eventId : null,
          eventTitle: event ? (event.eventName || null) : null,
          eventName: event ? (event.eventName || null) : null,
          eventCategory: event && Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : null,
          eventType: event ? (event.eventType || null) : null,
          amount: payment.amount,
          discountAmount: payment.discountAmount,
          finalAmount: payment.finalAmount,
          promoCode: payment.promoCode,
          status: payment.status,
          stripePaymentIntentId: payment.stripePaymentIntentId,
          stripePaymentId: payment.stripePaymentId,
          createdAt: payment.createdAt,
          updatedAt: payment.updatedAt,
        };
      })
    );

    res.status(200).json({
      success: true,
      data: {
        payments: paymentsWithDetails,
        userId: targetUserId, // Sequential userId
        requestedBy: loggedInUserId, // Sequential userId of requester
        limit: limitNum,
        skip: skipNum,
        total: paymentsWithDetails.length,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get payment by ID
 * @route   GET /api/payments/:id
 * @access  Private
 */
const getPaymentById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const payment = await Payment.findById(id);
    if (!payment) {
      return res.status(404).json({
        success: false,
        error: 'Payment not found',
      });
    }

    // Check if user owns this payment
    if (payment.userId.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to view this payment',
      });
    }

    const event = await Event.findById(payment.eventId);

    res.status(200).json({
      success: true,
      data: {
        payment: {
          paymentId: payment.paymentId,
          eventId: event ? event.eventId : null,
          eventTitle: event ? (event.eventName || null) : null,
          eventName: event ? (event.eventName || null) : null,
          eventCategory: event && Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : null,
          eventType: event ? (event.eventType || null) : null,
          amount: payment.amount,
          discountAmount: payment.discountAmount,
          finalAmount: payment.finalAmount,
          promoCode: payment.promoCode,
          status: payment.status,
          stripePaymentIntentId: payment.stripePaymentIntentId,
          stripePaymentId: payment.stripePaymentId,
          createdAt: payment.createdAt,
          updatedAt: payment.updatedAt,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createPaymentOrder,
  verifyPayment,
  getPaymentHistory,
  getPaymentById,
};

