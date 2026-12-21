const stripe = require('stripe');
const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const EventJoin = require('../../models/EventJoin');
const Notification = require('../../models/Notification');
const User = require('../../models/User');
const { findEventById } = require('../../utils/eventHelper');
const { calculatePrimaryRefund } = require('../../utils/refundHelper');
const addGuestsService = require('../../services/addGuests.service');
const {
  sendPlayerCancelledBookingNotification,
  sendHostCancelledBookingNotification,
  sendWaitlistSpotAvailableNotification,
} = require('../../services/eventNotification.service');
const Waitlist = require('../../models/Waitlist');
const promoRedemption = require('../../services/promoRedemption.service');

// A cancelled paid booking must not keep its promo use: refund a confirmed redemption, and release one whose
// confirm never landed (still 'reserved'), otherwise the code's usedCount stays up with nothing in its stats.
const giveBackPromo = async (bookingId) => {
  await promoRedemption.refund({ bookingId }, 'booking_cancelled');
  await promoRedemption.release({ bookingId }, 'booking_cancelled');
};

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

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

const cancelBooking = async (req, res, next) => {
  try {
    const { bookingId } = req.params;
    const userId = req.user.id;

    if (!bookingId) {
      return res.status(400).json({
        success: false,
        error: 'Booking ID is required',
      });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: 'Booking not found',
      });
    }

    if (booking.userId.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to cancel this booking',
      });
    }

    // Guests added after booking: cancelling an add-on removes just its guests (with the usual refund rules);
    // the player and everyone else stay. Cancelling the ORIGINAL booking cancels the whole party (below).
    if (booking.kind === 'addon') {
      try {
        const result = await addGuestsService.cancelAddOnBooking({ addon: booking, userId });
        const updatedAddon = await Booking.findById(bookingId);
        return res.status(200).json({
          success: true,
          message: result.refundedTotal > 0 ? 'Added guests removed and refund processed successfully' : 'Added guests removed successfully',
          data: {
            booking: {
              bookingId: updatedAddon.bookingId,
              status: updatedAddon.status,
              kind: 'addon',
              cancelledAt: updatedAddon.cancelledAt || updatedAddon.updatedAt,
              previousStatus: result.previousStatus,
            },
            removedGuests: result.removed,
            refund: { processed: result.refundedTotal > 0, amount: result.refundedTotal },
          },
        });
      } catch (addonErr) {
        if (addonErr instanceof addGuestsService.GuestError) {
          return res.status(addonErr.statusCode).json({ success: false, error: addonErr.message, code: addonErr.code });
        }
        throw addonErr;
      }
    }

    if (booking.status === 'cancelled') {
      return res.status(400).json({
        success: false,
        error: 'Booking is already cancelled',
      });
    }

    if (booking.status === 'failed') {
      return res.status(400).json({
        success: false,
        error: 'Cannot cancel a failed booking',
      });
    }

    let payment = null;
    let refundProcessed = false;
    let refundEligible = false;
    let refundReason = 'No refund applicable';
    let refundData = null;
    let addOnSummary = { count: 0, refundedTotal: 0, vatRetainedTotal: 0, details: [] };
    // What the original booking itself got back (the added guests' refunds are in addOnSummary)
    let primaryRefundAmount = 0;
    let primaryVatRetained = 0;

    // Cancelling a booking that was never paid: give its promo reservation back now instead of waiting for the sweeper
    if (booking.status === 'pending') {
      await promoRedemption.release({ bookingId: booking._id }, 'booking_cancelled');
    }

    if (booking.status === 'booked') {
      const event = await findEventById(booking.eventId);

      if (!event) {
        return res.status(404).json({
          success: false,
          error: 'Event not found',
        });
      }

      const eventDateTime = booking.occurrenceStart || event.eventDateTime || event.gameStartDate;
      if (eventDateTime) {
        const eventStartTime = new Date(eventDateTime);
        const now = new Date();

        if (eventStartTime <= now) {
          return res.status(400).json({
            success: false,
            error: 'Cannot cancel booking. Event has already started.',
            eventStartTime: eventStartTime.toISOString(),
            currentTime: now.toISOString(),
          });
        }
      }

      // Cancelling the original booking cancels the whole party: void / refund every add-on first
      // (EventJoin.leave below then frees all seats, including the added guests').
      addOnSummary = await addGuestsService.cancelAddOns({ primary: booking, event, mode: 'player' });

      if (booking.paymentId) {
        payment = await Payment.findById(booking.paymentId);
      }

      if (!payment && booking.paymentIntentId) {
        payment = await Payment.findByStripePaymentIntentId(booking.paymentIntentId);
      }

      if (payment) {
        if (payment.status === 'refunded') {
          refundReason = 'Payment was already refunded earlier';
          refundEligible = true;
          await giveBackPromo(booking._id);
        } else if (payment.status === 'success') {
          // Check refund policy and window
          const occurrenceStart = booking.occurrenceStart ? new Date(booking.occurrenceStart) : null;
          const policy = event.policyJoind || 'before-event';
          
          if (policy === 'no-refund') {
            refundEligible = false;
            refundReason = 'Event has a no-refund policy';
          } else if (policy === 'before-event' && occurrenceStart) {
            const timeToEvent = occurrenceStart.getTime() - Date.now();
            refundEligible = timeToEvent >= TWENTY_FOUR_HOURS_MS;
            refundReason = refundEligible 
              ? 'Cancelled more than 24 hours before event' 
              : 'Cancelled less than 24 hours before event, so no refund applicable';
          } else {
            // Default to no refund if policy unknown or date missing
            refundEligible = false;
            refundReason = 'No refund applicable for this event or missing occurrence data';
          }

          if (refundEligible) {
            if (payment.paymentMethod === 'promo_free') {
              // 100% promo booking: no Stripe charge to refund. Inside the cancellation window the promo use is
              // given back (and the Rally top-up owed drops to 0); outside it the redemption stays confirmed.
              refundReason = 'Free booking (100% promo code) cancelled; no payment to refund';
              await Payment.markRefundNotEligible(payment.paymentId || payment._id, refundReason);
              await giveBackPromo(booking._id);
            } else if (!payment.stripePaymentIntentId) {
              refundReason = 'Refund eligible, but Stripe payment intent is missing';
              await Payment.markRefundFailed(
                payment.paymentId || payment._id,
                'Refund eligible, but Stripe payment intent is missing'
              );
            } else {
              // Aware of guests already refunded one by one (then only the rest is refunded, under its own key)
              const { refundAmount, vatAmount, refundAmountInCents, refundAmountTotal, idempotencyKey } = calculatePrimaryRefund(payment, booking);

              if (refundAmountInCents <= 0) {
                refundReason = 'No refundable booking amount (after 5% VAT deduction)';
                await Payment.markRefundNotEligible(payment.paymentId || payment._id, refundReason);
                // Nothing to pay back (e.g. a 100% promo booking cancelled in time): the promo use is given back
                await giveBackPromo(booking._id);
              } else {
                try {
                  const stripeClient = getStripeInstance();

                  const refund = await stripeClient.refunds.create({
                    payment_intent: payment.stripePaymentIntentId,
                    amount: refundAmountInCents,
                  }, {
                    idempotencyKey,
                  });

                  await Payment.markRefunded(payment.paymentId || payment._id, {
                    refundId: refund.id,
                    refundStatus: refund.status || 'succeeded',
                    refundAmount: refundAmountTotal,
                    vatRetained: vatAmount,
                    refundedAt: new Date(),
                    refundReason: 'Booking amount refunded (5% VAT is non-refundable)',
                  });

                  refundProcessed = true;
                  // Give the promo use back; the Rally top-up owed to the organiser drops to 0
                  await giveBackPromo(booking._id);
                  refundReason = `Booking refund of AED ${refundAmount} processed successfully (5% VAT of AED ${vatAmount} is non-refundable)`;

                  // The player's refund notification is sent once below, with the guests' refunds added in
                  primaryRefundAmount = refundAmount;
                  primaryVatRetained = vatAmount;

                  refundData = {
                    refundId: refund.id,
                    refundStatus: refund.status || 'succeeded',
                    refundAmount: refundAmount,
                    vatRetained: vatAmount,
                    refundedAt: new Date(),
                  };
                } catch (refundError) {
                  await Payment.markRefundFailed(
                    payment.paymentId || payment._id,
                    refundError.message || 'Refund failed at Stripe'
                  );

                  refundProcessed = false;
                  refundReason = refundError.message || 'Refund failed at Stripe';
                  refundData = {
                    refundStatus: 'failed',
                  };
                }
              }
            }
          } else {
            // Not eligible - already set refundReason above
            await Payment.markRefundNotEligible(
              payment.paymentId || payment._id,
              refundReason
            );
          }
        } else {
          refundReason = `No refund processed because payment status is '${payment.status}'`;
        }
      } else {
        refundReason = 'No linked payment record found';
      }

      try {
        await EventJoin.leave(userId, booking.eventId, booking.occurrenceStart);

        // After leaving, notify waitlisted players that a spot is available
        try {
          // Fire and forget waitlist notifications
          Waitlist.getEventWaitlist(booking.eventId).then(waitlistUsers => {
            if (waitlistUsers && waitlistUsers.length > 0) {
              console.log(`📣 [CANCEL-BOOKING] Notifying ${waitlistUsers.length} waitlisted users for event: ${booking.eventId}`);
              waitlistUsers.forEach(waitlistItem => {
                if (waitlistItem.user) {
                  sendWaitlistSpotAvailableNotification({
                    user: waitlistItem.user,
                    event: event
                  }).catch(err => console.error('Waitlist notification failed:', err.message));
                }
              });
            }
          }).catch(err => console.error('Error fetching waitlist for notification:', err.message));
        } catch (waitlistErr) {
          console.error('Waitlist processing error:', waitlistErr.message);
        }
      } catch (leaveError) {
        console.log('User not found in EventJoin (may have been removed already):', leaveError.message);
      }

      // Totals across the original booking and the guests added after it
      const totalRefunded = Math.round((primaryRefundAmount + addOnSummary.refundedTotal) * 100) / 100;
      const totalVatRetained = Math.round((primaryVatRetained + addOnSummary.vatRetainedTotal) * 100) / 100;
      const anyRefundProcessed = refundProcessed || addOnSummary.refundedTotal > 0;

      // Final Notifications
      try {
        const playerName = req.user.fullName || 'A player';
        const eventTitle = event.eventName || 'the event';

        // 1. In-app: Notify Organiser
        await Notification.create(
          event.creatorId,
          'event_booking_cancelled',
          'Booking Cancelled',
          `${playerName} cancelled their booking for "${eventTitle}"`,
          {
            eventId: event._id.toString(),
            bookingId: booking._id || bookingId,
            playerName,
            playerId: req.user.userId || req.user.id,
            playerProfilePic: req.user.profilePic || null,
            eventName: event.eventName || event.gameTitle || 'Event',
            occurrenceStart: booking.occurrenceStart,
          }
        );

        // 2. In-app: Notify Player. One refund notice for the whole party: the original booking plus every added guest
        if (anyRefundProcessed) {
          const guestPart = addOnSummary.refundedTotal > 0
            ? ` (AED ${primaryRefundAmount} for your booking + AED ${addOnSummary.refundedTotal} for your added guests)`
            : '';
          await Notification.create(
            userId,
            'refund_initiated',
            'Refund Initiated',
            `Your refund of AED ${totalRefunded} for ${eventTitle}${guestPart} has been initiated (5% VAT of AED ${totalVatRetained} is non-refundable) and should reflect in your account soon.`,
            {
              eventId: booking.eventId,
              bookingId: booking._id || bookingId,
              refundAmount: totalRefunded,
              vatRetained: totalVatRetained,
              eventName: event.eventName,
            }
          );
        } else {
          await Notification.create(
            userId,
            'booking_cancelled',
            'Booking Cancelled',
            `Your booking for "${eventTitle}" has been cancelled.`,
            {
              eventId: event._id.toString(),
              bookingId: booking._id || bookingId,
              eventName: eventTitle,
              occurrenceStart: booking.occurrenceStart,
            }
          );
        }
      } catch (notifError) {
        console.error('Error sending final cancellation in-app notifications:', notifError.message);
      }

      // 3. Email/WhatsApp: Notify Player
      try {
        const playerUser = await User.findById(userId);
        if (playerUser) {
          // Fire and forget email/WhatsApp notifications to speed up response
          sendPlayerCancelledBookingNotification({
            user: playerUser,
            event,
            booking,
            refundMessage: anyRefundProcessed
              ? (addOnSummary.refundedTotal > 0
                ? `Refund of AED ${totalRefunded} processed (AED ${primaryRefundAmount} for your booking + AED ${addOnSummary.refundedTotal} for your added guests; 5% VAT of AED ${totalVatRetained} is non-refundable)`
                : refundReason)
              : null,
          }).catch((playerNotifError) => {
            console.error('Player cancellation email/WhatsApp failed:', playerNotifError.message);
          });
        }
      } catch (userFetchError) {
        console.error('Failed to fetch user for player notification:', userFetchError.message);
      }

      // 4. Email/WhatsApp: Notify Organiser
      try {
        const playerUser = await User.findById(userId);
        // Fire and forget email/WhatsApp notifications to speed up response
        sendHostCancelledBookingNotification({
          player: playerUser || { fullName: req.user.fullName || 'A player' },
          event,
          booking,
        }).catch((hostNotifError) => {
          console.error('Host cancellation email/WhatsApp failed:', hostNotifError.message);
        });
      } catch (userFetchError) {
        console.error('Failed to fetch user for host notification:', userFetchError.message);
      }
    }

    // Cancel Stripe PaymentIntent for pending bookings that never completed payment
    if (booking.status === 'pending' && booking.paymentIntentId) {
      try {
        const stripeClient = getStripeInstance();
        await stripeClient.paymentIntents.cancel(booking.paymentIntentId);
      } catch (piCancelErr) {
        // PI may already be canceled, expired, or succeeded — that's fine
        console.log('PaymentIntent cancel skipped:', piCancelErr.message);
      }
    }

    await Booking.updateStatus(bookingId, 'cancelled', {
      cancelledAt: new Date(),
    });

    const updatedBooking = await Booking.findById(bookingId);

    return res.status(200).json({
      success: true,
      message: (refundProcessed || addOnSummary.refundedTotal > 0)
        ? 'Booking cancelled and refund processed successfully'
        : 'Booking cancelled successfully',
      data: {
        booking: {
          bookingId: updatedBooking.bookingId,
          status: updatedBooking.status,
          cancelledAt: updatedBooking.cancelledAt || updatedBooking.updatedAt,
          previousStatus: booking.status,
        },
        refund: {
          eligible: refundEligible,
          processed: refundProcessed,
          message: refundReason,
          paymentId: payment ? payment.paymentId : null,
          paymentStatusBeforeCancel: payment ? payment.status : null,
          details: refundData,
          // Original booking + added guests, 5% VAT excluded
          totalRefunded: Math.round((primaryRefundAmount + addOnSummary.refundedTotal) * 100) / 100,
        },
        // Guests added after booking are cancelled with the party; their payments are refunded separately
        addOns: {
          cancelled: addOnSummary.count,
          refundedTotal: addOnSummary.refundedTotal,
          details: addOnSummary.details,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = cancelBooking;