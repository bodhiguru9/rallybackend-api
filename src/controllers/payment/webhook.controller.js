const stripe = require('stripe');
const Payment = require('../../models/Payment');
const promoRedemption = require('../../services/promoRedemption.service');
const { confirmPromoForPayment, promoFieldsFromPayment } = require('../../services/promoCheckout.service');
const Event = require('../../models/Event');
const Booking = require('../../models/Booking');
const EventJoin = require('../../models/EventJoin');
const User = require('../../models/User');
const Notification = require('../../models/Notification');
const { findEventById } = require('../../utils/eventHelper');
const pricingTiers = require('../../utils/pricingTiers');
const EventJoinRequest = require('../../models/EventJoinRequest');
const addGuestsService = require('../../services/addGuests.service');
const { getDB } = require('../../config/database');
const { ObjectId } = require('mongodb');
const { 
  sendBookingConfirmedNotification,
  sendHostBookingNotification,
  sendWaitlistEventFullNotification
} = require('../../services/eventNotification.service');

// Initialize Stripe lazily
let stripeInstance = null;

const getStripeInstance = () => {
  if (!stripeInstance) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) {
      throw new Error('Stripe credentials not configured');
    }
    stripeInstance = stripe(secretKey);
  }
  return stripeInstance;
};

/**
 * @desc    Stripe Webhook Handler
 * @route   POST /api/payments/webhook
 * @access  Public
 */
const stripeWebhook = async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;

  try {
    const stripeInstance = getStripeInstance();
    // Verify the webhook signature
    // IMPORTANT: req.body MUST be the raw buffer here. 
    // This requires express.raw() middleware on the route.
    event = stripeInstance.webhooks.constructEvent(req.body, sig, endpointSecret);
  } catch (err) {
    console.error(`⚠️  Webhook signature verification failed: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Handle the event
  try {
    switch (event.type) {
      case 'payment_intent.succeeded':
        const paymentIntent = event.data.object;
        await handlePaymentIntentSucceeded(paymentIntent);
        break;
      
      case 'payment_intent.payment_failed':
      case 'payment_intent.canceled':
        const failedIntent = event.data.object;
        await handlePaymentIntentFailed(
          failedIntent,
          event.type === 'payment_intent.canceled' ? 'payment_canceled' : 'payment_failed'
        );
        break;
        
      default:
        console.log(`Unhandled event type ${event.type}`);
    }

    // Return a 200 response to acknowledge receipt of the event
    res.json({received: true});
  } catch (err) {
    console.error(`Error processing webhook: ${err.message}`);
    // Return 500 so Stripe retries the webhook
    res.status(500).send(`Error processing webhook: ${err.message}`);
  }
};

const handlePaymentIntentSucceeded = async (paymentIntent) => {
  const payment_intent_id = paymentIntent.id;

  // Find payment record
  const payment = await Payment.findByStripePaymentIntentId(payment_intent_id);
  if (!payment) {
    console.error(`Webhook: Payment record not found for intent ${payment_intent_id}`);
    return;
  }

  // Atomically claim this payment as 'success'. If verifyPayment already
  // processed it, claimSuccess returns null and we skip all side effects
  // (promo increment, EventJoin, notifications) to avoid duplicates.
  const claimed = await Payment.claimSuccess(
    payment.paymentId || payment._id,
    paymentIntent.id,
    paymentIntent.payment_method
  );

  if (!claimed) {
    console.log(`⚠️ [DUPLICATE IGNORED] Webhook ignored for PI: ${payment_intent_id} (already claimed by verify)`);
    // Guests added after booking: the claim winner may have crashed before adding the seats. Re-applying is
    // idempotent (seats are added once per booking), so Stripe's webhook retry heals it.
    const claimedBooking = await Booking.findByPaymentIntentId(payment_intent_id);
    if (claimedBooking && claimedBooking.kind === 'addon' && claimedBooking.status === 'pending') {
      await addGuestsService.confirmAddOn(claimedBooking._id);
    }
    return;
  }

  console.log(`✅ [PAYMENT CLAIMED] By WEBHOOK — PI: ${payment_intent_id}, PaymentID: ${payment.paymentId || payment._id}`);

  // Confirm promo redemption(s) (replaces the old usage-count increment)
  await confirmPromoForPayment(payment, payment_intent_id);

  // If payment is for a package, activate package purchase
  if (payment.type === 'package' || payment.packageId) {
    try {
      const PackagePurchase = require('../../models/PackagePurchase');
      const Package = require('../../models/Package');
      const { getDB } = require('../../config/database');
      const db = getDB();
      const pkg = await Package.findById(payment.packageId);

      let purchase = payment.purchaseId ? await PackagePurchase.findById(payment.purchaseId) : null;
      if (!purchase && pkg) {
        purchase = await PackagePurchase.create({
          userId: payment.userId,
          packageId: pkg._id,
          organiserId: pkg.organiserId,
          validityMonths: pkg.validityMonths || 1,
          maxEvents: (pkg.maxEvents !== undefined && pkg.maxEvents !== null) ? pkg.maxEvents : 0,
          ...promoFieldsFromPayment(payment),
        });
        await promoRedemption.linkPackagePurchase(payment.stripePaymentIntentId, purchase._id);

        const query = payment._id ? { _id: payment._id } : { paymentId: payment.paymentId };
        await db.collection('payments').updateOne(
          query,
          { $set: { purchaseId: purchase._id, status: 'success', updatedAt: new Date() } }
        );

        // Send notifications (in-app + FCM push) to organiser & player
        try {
          const { notifyOnPackagePurchase } = require('../../services/packageNotification.service');
          notifyOnPackagePurchase({
            buyerId: payment.userId,
            organiserId: pkg.organiserId,
            package: pkg,
            purchase,
          }).catch((notifErr) => {
            console.error('Webhook: Failed to send package notifications:', notifErr.message);
          });
        } catch (notifErr) {
          console.error('Webhook: Failed to send package notifications:', notifErr.message);
        }
      }
    } catch (packageErr) {
      console.error('Webhook: Error processing package purchase:', packageErr);
    }
    return;
  }

  // Guests added after booking: the player already has a join, so this must NOT go through EventJoin.join
  // (it would throw "Already joined" and leave a paid booking pending with no seats added).
  const addonBooking = await Booking.findByPaymentIntentId(payment_intent_id);
  if (addonBooking && addonBooking.kind === 'addon') {
    const outcome = await addGuestsService.confirmAddOn(addonBooking._id);
    console.log(`Webhook: add-on ${addonBooking.bookingId} -> ${outcome.result}`);
    return;
  }

  let isNewlyBooked = false;

  // Update booking status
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

          // Remove request record and waitlist entry after successful join
          await EventJoinRequest.deleteActiveByUserAndEvent(payment.userId, existingBooking.eventId);
          const db = getDB();
          const waitlistCollection = db.collection('waitlist');
          await waitlistCollection.deleteMany({
            userId: typeof payment.userId === 'string' ? new ObjectId(payment.userId) : payment.userId,
            eventId: typeof existingBooking.eventId === 'string' ? new ObjectId(existingBooking.eventId) : existingBooking.eventId,
            status: { $in: ['pending', 'accepted'] },
          });

          // Check if event is now full, and notify remaining waitlisters
          const currentOccupied = await EventJoin.getParticipantCount(existingBooking.eventId, existingBooking.occurrenceStart);
          if (maxGuest - currentOccupied <= 0) {
            const Waitlist = require('../../models/Waitlist');
            const remainingWaitlist = await Waitlist.getEventWaitlist(existingBooking.eventId);
            if (remainingWaitlist && remainingWaitlist.length > 0) {
              const usersToNotify = remainingWaitlist.map(w => w.user).filter(Boolean);
              sendWaitlistEventFullNotification({
                users: usersToNotify,
                event: eventDoc
              }).catch(err => console.error('Webhook: Waitlist full notification failed:', err));
            }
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
              await promoRedemption.refund({ stripePaymentIntentId: payment_intent_id }, 'event_full_auto_refund');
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
              console.error('Webhook: Failed to auto-refund overbooked payment:', refundError.message);
            }
          } else if (joinError.message !== 'Already joined this occurrence') {
            console.error('Webhook: Error joining event:', joinError);
          }
        }
      }
      
      booking = await Booking.findById(existingBooking.bookingId);
    } else {
      // Create new booking (fallback for older flow)
      const event = await findEventById(payment.eventId);
      if (event) {
        const existingBookingForPayment = await Booking.findByPaymentId(payment.paymentId);
        const hasJoined = await EventJoin.hasJoined(
          payment.userId,
          event._id,
          payment.occurrenceStart || null
        );
        if (!hasJoined && !existingBookingForPayment) {
          const maxGuest = event.eventMaxGuest !== undefined ? event.eventMaxGuest : (event.gameSpots || 0);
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
                capacityLimit: maxGuest,
                ...pricingTiers.tierJoinOption(event, bookingData),
              }
            );

            isNewlyBooked = true;

            // Cleanup request record and waitlist entry
            await EventJoinRequest.deleteActiveByUserAndEvent(payment.userId, event._id);
            const db = getDB();
            const waitlistCollection = db.collection('waitlist');
            await waitlistCollection.deleteMany({
              userId: typeof payment.userId === 'string' ? new ObjectId(payment.userId) : payment.userId,
              eventId: event._id,
              occurrenceStart: payment.occurrenceStart || null,
              status: { $in: ['pending', 'accepted'] },
            });

            // Check if event is now full, and notify remaining waitlisters
            const currentOccupied = await EventJoin.getParticipantCount(event._id, payment.occurrenceStart || null);
            if (maxGuest - currentOccupied <= 0) {
              const Waitlist = require('../../models/Waitlist');
              const remainingWaitlist = await Waitlist.getEventWaitlist(event._id);
              if (remainingWaitlist && remainingWaitlist.length > 0) {
                const usersToNotify = remainingWaitlist.map(w => w.user).filter(Boolean);
                sendWaitlistEventFullNotification({
                  users: usersToNotify,
                  event: event
                }).catch(err => console.error('Webhook: Waitlist full notification (fallback) failed:', err));
              }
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
                await promoRedemption.refund({ stripePaymentIntentId: payment_intent_id }, 'event_full_auto_refund');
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
                console.error('Webhook: Failed to auto-refund overbooked payment (fallback):', refundError.message);
              }
            } else if (joinError.message !== 'Already joined this occurrence') {
              console.error('Webhook: Error joining event (fallback):', joinError);
            }
          }
        }
      }
    }
  } catch (bookingError) {
    console.error('Webhook: Error updating booking:', bookingError);
  }

  // Notifications
  if (booking && isNewlyBooked) {
    try {
      // Do NOT await these so we can return quickly, but we are in a webhook worker anyway.
      // We will look up the user and event without blocking the main thread.
      User.findById(payment.userId).then(user => {
        findEventById(booking.eventId).then(eventForNotification => {
          if (user && eventForNotification) {
            sendBookingConfirmedNotification({
              user,
              event: eventForNotification,
              booking,
            }).catch(err => console.error('Webhook: Booking confirmation notification failed:', err));

            sendHostBookingNotification({
              player: user,
              event: eventForNotification,
              booking,
            }).catch(err => console.error('Webhook: Host booking notification failed:', err));
          }
        }).catch(err => console.error(err));
      }).catch(err => console.error(err));
    } catch (notificationError) {
      console.error('Webhook: Notification setup failed:', notificationError);
    }
  }
};

const handlePaymentIntentFailed = async (paymentIntent, reason = 'payment_failed') => {
  const payment_intent_id = paymentIntent.id;

  // Give the promo use(s) back (no-op when there are none, idempotent)
  await promoRedemption.release({ stripePaymentIntentId: payment_intent_id }, reason);

  const payment = await Payment.findByStripePaymentIntentId(payment_intent_id);
  if (!payment) {
    console.error(`Webhook: Payment record not found for failed intent ${payment_intent_id}`);
    return;
  }

  // Update payment status to failed
  await Payment.updateStatus(payment.paymentId || payment._id, 'failed');

  // A cancelled PaymentIntent (abandoned checkout or expired promo reservation) can't be paid any more:
  // close its still-pending booking so the player starts a fresh checkout.
  if (reason === 'payment_canceled') {
    const pendingBooking = await Booking.findByPaymentIntentId(payment_intent_id);
    if (pendingBooking && pendingBooking.status === 'pending') {
      await Booking.updateStatus(pendingBooking.bookingId, 'failed');
      // an add-on's organiser approval can be used again after an abandoned payment
      if (pendingBooking.kind === 'addon' && pendingBooking.guestRequestId) {
        await require('../../models/GuestAddRequest').release(pendingBooking.guestRequestId, pendingBooking._id);
      }
    }
  }

  // We leave the booking as pending so user can retry, or mark it failed?
  // Existing logic just leaves it pending for user to retry.
  console.log(`Webhook: Payment intent ${payment_intent_id} failed. Status updated.`);
};

module.exports = {
  stripeWebhook
};
