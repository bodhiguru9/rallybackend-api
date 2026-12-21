const { hasTiers } = require('../../utils/pricingTiers');
const Event = require('../../models/Event');
const EventJoin = require('../../models/EventJoin');
const Waitlist = require('../../models/Waitlist');
const User = require('../../models/User');
const Notification = require('../../models/Notification');
const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const { findEventById, validateEventId } = require('../../utils/eventHelper');
const { calculatePrimaryRefund } = require('../../utils/refundHelper');
const addGuestsService = require('../../services/addGuests.service');
const { getPaginationParams, createPaginationResponse } = require('../../utils/pagination');
const { validateAgeForEvent } = require('../../utils/ageRestriction');
const { getDB } = require('../../config/database');
const { ObjectId } = require('mongodb');
const EventJoinRequest = require('../../models/EventJoinRequest');
const {
  sendWaitlistSpotAvailableNotification,
  sendPlayerCancelledBookingNotification,
} = require('../../services/eventNotification.service');
const { sendPushToMany } = require('../../services/push.service');

/**
 * @desc    Join a public event (only for public events)
 * @route   POST /api/events/:eventId/join
 * @access  Private
 */
   const normalizeIso = (value) => {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString();
};

const joinEvent = async (req, res, next) => {
  try {
    const { eventId } = req.params;
    const userId = req.user.id;
    const requestedOccurrenceStart = req.body.occurrenceStart || req.query.occurrenceStart || null;
const requestedOccurrenceEnd = req.body.occurrenceEnd || req.query.occurrenceEnd || null;

    // Validate eventId format
    const validation = validateEventId(eventId);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: validation.error,
        eventId: eventId,
      });
    }

 

    // Find event by either sequential ID or ObjectId
    const event = await findEventById(eventId);
    if (!event) {
      return res.status(404).json({
        success: false,
        error: `Event not found with ID: ${eventId}. Please verify the event ID is correct.`,
        eventId: eventId,
        suggestion: 'Use GET /api/events/all to see all available events.',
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

const eventEndTimeForJoining = occurrenceEnd 
  ? new Date(occurrenceEnd) 
  : new Date(new Date(occurrenceStart).getTime() + 60 * 60 * 1000);

if (new Date() > eventEndTimeForJoining) {
  return res.status(400).json({
    success: false,
    error: 'Cannot join an ended occurrence',
  });
}

    // Support both old and new field names for backward compatibility
    const isPrivate = event.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event.visibility === 'private');
    const approvalRequired = event.eventApprovalRequired === true || event.eventApprovalReq === true;
    const maxGuest = event.eventMaxGuest !== undefined ? event.eventMaxGuest : (event.gameSpots || 0);

    // Only public events without approval required can be joined directly
    if (isPrivate || approvalRequired) {
      return res.status(400).json({
        success: false,
        error: isPrivate
          ? 'This is a private event. Please use the join-request endpoint instead.'
          : 'This event requires organiser approval. Please use the join-request endpoint instead.',
        action: 'join-request',
        joinRequestEndpoint: `/api/events/${eventId}/join-request`,
      });
    }

    // A tiered event is always paid and every seat belongs to a tier: it can only be booked through the
    // booking flow with a tierId, never through this direct (unpaid) join.
    if (hasTiers(event)) {
      return res.status(400).json({
        success: false,
        error: 'This event has price tiers. Choose a ticket and book it to join.',
        code: 'TIER_REQUIRED',
      });
    }

    // Age restriction check (players only)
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

    // Check actual booked spots (more accurate than eventTotalAttendNumber)
    const queryOccurrence = isRecurring ? occurrenceStart : null;
    const currentJoinedCount = await EventJoin.getParticipantCount(event._id, queryOccurrence);
    const spotsFull = currentJoinedCount >= maxGuest;

    // If event is full, redirect to waitlist
    if (spotsFull) {
      return res.status(400).json({
        success: false,
        error: 'Event is full. All spots have been booked.',
        message: 'Please join the waitlist to be notified when a spot becomes available.',
        spotsInfo: {
          totalSpots: maxGuest,
          spotsBooked: currentJoinedCount,
          spotsLeft: 0,
          spotsFull: true,
        },
        action: 'join-waitlist',
        waitlistEndpoint: `/api/events/${eventId}/join-waitlist`,
      });
    }

    // Parse guest count and validate against available spots
    const reqGuestsCount = parseInt(req.body.guestsCount || req.query.guestsCount || 1, 10);
    const safeGuestsCount = isNaN(reqGuestsCount) || reqGuestsCount < 1 ? 1 : reqGuestsCount;
    const availableSpots = maxGuest - currentJoinedCount;

    if (safeGuestsCount > availableSpots) {
      return res.status(400).json({
        success: false,
        error: `Only ${availableSpots} spot(s) available. Your party size of ${safeGuestsCount} exceeds the available spots.`,
        spotsInfo: { totalSpots: maxGuest, spotsBooked: currentJoinedCount, spotsLeft: availableSpots },
      });
    }

    // Check if already joined (use MongoDB ObjectId from found event)
    const hasJoined = await EventJoin.hasJoined(userId, event._id, queryOccurrence);
    if (hasJoined) {
      return res.status(400).json({
        success: false,
        error: 'Already joined this occurrence',
      });
    }

    // Join event with the atomic capacity guard (prevents overbooking the last
    // spot under concurrency).
    try {
      await EventJoin.join(userId, event._id, occurrenceStart, {
        occurrenceEnd,
        parentEventId: event.eventId,
        guestsCount: safeGuestsCount,
        capacityLimit: maxGuest,
      });
    } catch (joinErr) {
      if (joinErr && joinErr.code === 'EVENT_FULL') {
        // Lost the race for the last spot(s) — route to the waitlist (same as the pre-check).
        const spotsBooked = await EventJoin.getParticipantCount(event._id, occurrenceStart);
        return res.status(400).json({
          success: false,
          error: 'Event is full. All spots have been booked.',
          message: 'Please join the waitlist to be notified when a spot becomes available.',
          spotsInfo: { totalSpots: maxGuest, spotsBooked, spotsLeft: 0, spotsFull: true },
          action: 'join-waitlist',
          waitlistEndpoint: `/api/events/${eventId}/join-waitlist`,
        });
      }
      throw joinErr; // e.g. 'Already joined this occurrence' → handled by outer catch
    }

    // Get updated event
    const updatedEvent = await findEventById(eventId);
    
    // Support both old and new field names
    const updatedTotalAttend = updatedEvent.eventTotalAttendNumber !== undefined ? updatedEvent.eventTotalAttendNumber : (updatedEvent.gameAttendNumbers || 0);
    const updatedMaxGuest = updatedEvent.eventMaxGuest !== undefined ? updatedEvent.eventMaxGuest : (updatedEvent.gameSpots || 0);

    const responseData = {
      success: true,
      message: 'Successfully joined event',
      data: {
        event: {
          eventId: updatedEvent.eventId,
          eventTotalAttendNumber: updatedTotalAttend,
          eventMaxGuest: updatedMaxGuest,
          occurrenceStart: occurrenceStart,
occurrenceEnd: occurrenceEnd,
        },
      },
    };

    res.status(200).json(responseData);
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Leave an event
 * @route   DELETE /api/events/:eventId/join
 * @access  Private
 */
const leaveEvent = async (req, res, next) => {
  try {
    const { eventId } = req.params;
    const userId = req.user.id;
    const requestedOccurrenceStart = req.body.occurrenceStart || req.query.occurrenceStart || null;

    // Validate and find event first to get MongoDB ObjectId
    const validation = validateEventId(eventId);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: validation.error,
        eventId: eventId,
      });
    }

    const event = await findEventById(eventId);
    if (!event) {
      return res.status(404).json({
        success: false,
        error: `Event not found with ID: ${eventId}`,
        eventId: eventId,
      });
    }

    const isRecurring = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;

if (isRecurring && !requestedOccurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'occurrenceStart is required for recurring events',
  });
}

const occurrenceStart = normalizeIso(requestedOccurrenceStart || event.eventDateTime);

if (!occurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'Invalid occurrenceStart',
  });
}

    // Leave event (use MongoDB ObjectId from found event)
    const queryOccurrence = isRecurring ? occurrenceStart : null;
    const leftJoin = await EventJoin.leave(userId, event._id, queryOccurrence);

    // Also remove from waitlist collection if user is on waitlist
    const db = getDB();
    const waitlistCol = db.collection('waitlist');
    const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
    const waitlistResult = await waitlistCol.deleteMany({
      userId: userObjectId,
      eventId: event._id,
    });

    // Also remove from eventJoinRequests collection if present
    let requestDeleted = false;
    try {
      requestDeleted = await EventJoinRequest.deleteActiveByUserAndEvent(userId, event._id);
    } catch (e) {
      // Ignore
    }

    const left = leftJoin || waitlistResult.deletedCount > 0 || requestDeleted;

    if (!left) {
      return res.status(400).json({
        success: false,
        error: 'Not joined to this event and not in waitlist',
      });
    }

    // Create notification for organizer (event creator)
    try {
      const user = await User.findById(userId);
      const eventName = event.eventName || 'Event';
      await Notification.create(
        event.creatorId,
        'event_leave',
        'Player Left Event',
        `${user?.fullName || 'A player'} has left your event: ${eventName}`,
        {
          userId: userId,
          eventId: event._id.toString(),
          eventName: eventName,
          occurrenceStart: occurrenceStart,
        }
      );
    } catch (error) {
      // Don't fail the request if notification creation fails
      console.error('Error creating notification:', error);
    }

    // After leaving, notify waitlisted players that a spot is available
    try {
      // Fire and forget waitlist notifications
      Waitlist.getEventWaitlist(event._id).then(waitlistUsers => {
        if (waitlistUsers && waitlistUsers.length > 0) {
          console.log(`📣 [LEAVE-EVENT] Notifying ${waitlistUsers.length} waitlisted users for event: ${event.eventId}`);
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

    // Get updated event
    const updatedEvent = await findEventById(eventId);
    
    // Support both old and new field names
    const updatedTotalAttend = updatedEvent.eventTotalAttendNumber !== undefined ? updatedEvent.eventTotalAttendNumber : (updatedEvent.gameAttendNumbers || 0);

    res.status(200).json({
      success: true,
      message: 'Successfully left event',
      data: {
        event: {
          id: updatedEvent._id.toString(),
          eventTotalAttendNumber: updatedTotalAttend,
          occurrenceStart: occurrenceStart,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get event participants
 * @route   GET /api/events/:eventId/participants?page=1
 * @access  Public (or Private for creator)
 * 
 * Uses page-based pagination: 20 items per page
 * Query parameter: page (default: 1)
 */
const getParticipants = async (req, res, next) => {
  try {
    const { eventId } = req.params;
    const { page, perPage, skip } = getPaginationParams(req.query.page, req.query.limit || req.query.perPage || 20);

    // Validate and find event
    const validation = validateEventId(eventId);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: validation.error,
        eventId: eventId,
      });
    }

    const event = await findEventById(eventId);
    if (!event) {
      return res.status(404).json({
        success: false,
        error: `Event not found with ID: ${eventId}`,
        eventId: eventId,
      });
    }

    const requestedOccurrenceStart = req.query.occurrenceStart || null;
const isRecurring = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;

if (isRecurring && !requestedOccurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'occurrenceStart is required for recurring events',
  });
}

const occurrenceStart = normalizeIso(requestedOccurrenceStart || event.eventDateTime);

if (!occurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'Invalid occurrenceStart',
  });
}
    // Support both old and new field names for backward compatibility
    const isPrivate = event.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event.visibility === 'private');
    
    // Check if user can view participants
    // Public events: Anyone can view
    // Private events: Only creator can view (must be authenticated)
    if (isPrivate) {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required to view participants of private events',
        });
      }
      
      const isCreator = req.user.id === event.creatorId.toString();
      if (!isCreator) {
        return res.status(403).json({
          success: false,
          error: 'Not authorized to view participants. Only the event creator can view participants of private events.',
        });
      }
    }

    // Use MongoDB ObjectId from found event
    const queryOccurrence = isRecurring ? occurrenceStart : null;
    const rawParticipants = await EventJoin.getEventParticipants(event._id, queryOccurrence, perPage, skip);
    // Guest ids + phone numbers (and which price tier each player holds) are only for the organiser (they remove / edit a specific guest by id)
    const viewerIsCreator = !!req.user && req.user.id === event.creatorId.toString();
    const participants = viewerIsCreator ? rawParticipants : rawParticipants.map(({ guests, tierSeats, ...rest }) => rest);
    const totalCount = await EventJoin.getParticipantCount(event._id, queryOccurrence);
    const pagination = createPaginationResponse(totalCount, page, perPage);

    res.status(200).json({
      success: true,
      data: {
        participants,
        pagination,
        occurrence: {
  occurrenceStart,
},
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Remove participant from event (Creator/Admin only)
 * @route   DELETE /api/events/:eventId/participants/:userId
 * @access  Private (Creator only)
 */
const removeParticipant = async (req, res, next) => {
  try {
    const { eventId, userId } = req.params;
    const requestedOccurrenceStart = req.body.occurrenceStart || req.query.occurrenceStart || null;
    const organiserId = req.user.id;

    // Verify event exists and user is creator
    // Validate and find event
    const validation = validateEventId(eventId);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: validation.error,
        eventId: eventId,
      });
    }

    const event = await findEventById(eventId);
    if (!event) {
      return res.status(404).json({
        success: false,
        error: `Event not found with ID: ${eventId}`,
        eventId: eventId,
      });
    }

    if (event.creatorId.toString() !== organiserId) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to remove participants',
      });
    }

    const isRecurring = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;

if (isRecurring && !requestedOccurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'occurrenceStart is required for recurring events',
  });
}

const occurrenceStart = normalizeIso(requestedOccurrenceStart || event.eventDateTime);

if (!occurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'Invalid occurrenceStart',
  });
}

    // Resolve user to remove (supports sequential userId or MongoDB ObjectId)
    let userToRemove = null;
    if (!isNaN(userId) && parseInt(userId).toString() === userId) {
      userToRemove = await User.findByUserId(userId);
    } else {
      userToRemove = await User.findById(userId);
    }

    if (!userToRemove) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
        suggestion: 'Please provide a valid user ID (sequential userId like 5, or MongoDB ObjectId)',
      });
    }

    // Remove user from event (use MongoDB ObjectId from found event)
    const queryOccurrence = isRecurring ? occurrenceStart : null;
    const removed = await EventJoin.removeUser(event._id, userToRemove._id, queryOccurrence);
    if (!removed) {
      return res.status(400).json({
        success: false,
        error: 'User not found in event participants',
        occurrenceStart: occurrenceStart,
      });
    }

    // Notify removed player/user (best-effort)
    try {
      const organiser = await User.findById(organiserId);
      const organiserName = organiser?.communityName || organiser?.fullName || 'the organiser';
      const eventName = event.eventName || 'Event';

      await Notification.create(
        userToRemove._id,
        'event_participant_removed',
        'Removed from Event',
        `${organiserName} removed you from "${eventName}". If you paid for this event, your booking amount will be refunded shortly (5% VAT is non-refundable).`,
        {
          organiserId: organiserId,
          organiserName: organiserName,
          eventId: event._id.toString(),
          eventName: eventName,
          occurrenceStart: occurrenceStart,
        }
      );
    } catch (error) {
      console.error('Error creating removed-from-event notification:', error);
    }

    // After removal, notify waitlisted players that a spot is available
    try {
      // Fire and forget waitlist notifications
      Waitlist.getEventWaitlist(event._id).then(waitlistUsers => {
        if (waitlistUsers && waitlistUsers.length > 0) {
          console.log(`📣 [REMOVE-PARTICIPANT] Notifying ${waitlistUsers.length} waitlisted users for event: ${event.eventId}`);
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

    // ── Cancel the removed player's booking + issue refund if applicable ──────
    try {
      const queryOccurrenceStart = isRecurring ? occurrenceStart : null;
      const removedBooking = await Booking.findActiveByUserAndEvent(
        userToRemove._id,
        event._id,
        queryOccurrenceStart
      );

      if (removedBooking) {
        // Mark booking as cancelled
        await Booking.updateStatus(removedBooking.bookingId || removedBooking._id, 'cancelled', {
          cancelledAt: new Date(),
        });

        // Guests the player added after booking were paid separately: void / refund each add-on too
        // (organiser removal always refunds paid add-ons; 5 percent VAT is kept). The join is already gone.
        try {
          await addGuestsService.cancelAddOns({ primary: removedBooking, event, mode: 'organiser' });
        } catch (addOnErr) {
          console.error('[REMOVE-PARTICIPANT] Error cancelling add-on bookings:', addOnErr.message);
        }

        // Attempt Stripe refund if this was a paid booking
        let refundMessage = null;
        const targetDate = queryOccurrenceStart || event.eventDateTime || event.gameStartDate;
        const isEventInPast = targetDate && new Date(targetDate) <= new Date();

        if (!isEventInPast && (removedBooking.paymentIntentId || removedBooking.paymentId)) {
          try {
            const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
            let payment = null;
            if (removedBooking.paymentId) {
              payment = await Payment.findById(removedBooking.paymentId);
            }
            if (!payment && removedBooking.paymentIntentId) {
              payment = await Payment.findByStripePaymentIntentId(removedBooking.paymentIntentId);
            }

            if (payment && payment.status === 'success' && payment.stripePaymentIntentId) {
              const { refundAmount, vatAmount, refundAmountInCents, refundAmountTotal, idempotencyKey } = calculatePrimaryRefund(payment, removedBooking);

              if (refundAmountInCents > 0) {
                const refund = await stripe.refunds.create({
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
                  refundReason: 'Removed by organiser (5% VAT is non-refundable)',
                });
                refundMessage = `A refund of AED ${refundAmount} has been initiated (5% VAT of AED ${vatAmount} is non-refundable) and should reflect in your account shortly.`;
                console.log(`💸 [REMOVE-PARTICIPANT] Refund issued for booking ${removedBooking.bookingId}: AED ${refundAmount} (VAT AED ${vatAmount} withheld)`);
              }
            }
          } catch (refundErr) {
            console.error('[REMOVE-PARTICIPANT] Stripe refund failed:', refundErr.message);
            // Don't block removal — refund failure is non-fatal
          }
        }

        // Email/WhatsApp notification to removed player (fire-and-forget)
        sendPlayerCancelledBookingNotification({
          user: userToRemove,
          event,
          booking: removedBooking,
          refundMessage,
        }).catch(err => console.error('[REMOVE-PARTICIPANT] Player email/WhatsApp notification failed:', err.message));

        console.log(`📋 [REMOVE-PARTICIPANT] Booking ${removedBooking.bookingId} cancelled for user ${userToRemove.userId}`);
      }
    } catch (bookingCancelErr) {
      // Non-fatal: log but don't fail the removal response
      console.error('[REMOVE-PARTICIPANT] Error cancelling booking:', bookingCancelErr.message);
    }

    // Get updated event
    const updatedEvent = await findEventById(eventId);
    
    // Support both old and new field names
    const updatedTotalAttend = updatedEvent.eventTotalAttendNumber !== undefined ? updatedEvent.eventTotalAttendNumber : (updatedEvent.gameAttendNumbers || 0);

    res.status(200).json({
      success: true,
      message: 'Participant removed successfully',
      data: {
        removedUser: {
          userId: userToRemove.userId,
          mongoId: userToRemove._id.toString(),
          userType: userToRemove.userType,
          fullName: userToRemove.fullName || null,
          email: userToRemove.email || null,
          profilePic: userToRemove.profilePic || null,
        },
        event: {
          id: updatedEvent._id.toString(),
          eventId: updatedEvent.eventId,
          eventTotalAttendNumber: updatedTotalAttend,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Check if user has joined event
 * @route   GET /api/events/:eventId/join-status
 * @access  Private
 */
const getJoinStatus = async (req, res, next) => {
  try {
    const { eventId } = req.params;
    const userId = req.user.id;
    const requestedOccurrenceStart = req.query.occurrenceStart || req.body.occurrenceStart || null;

    // Validate and find event
    const validation = validateEventId(eventId);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: validation.error,
        eventId: eventId,
      });
    }

    const event = await findEventById(eventId);
    if (!event) {
      return res.status(404).json({
        success: false,
        error: `Event not found with ID: ${eventId}`,
        eventId: eventId,
      });
    }

    const isRecurringEvent = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;

if (isRecurringEvent && !requestedOccurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'occurrenceStart is required for recurring events',
  });
}

const occurrenceStart = normalizeIso(requestedOccurrenceStart || event.eventDateTime);

if (!occurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'Invalid occurrenceStart',
  });
}

    let hasJoined = false;
    let inWaitlist = false;

    // Support both old and new field names for backward compatibility
    const isPrivate = event.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event.visibility === 'private');

    // Use MongoDB ObjectId from found event
    if (!isPrivate) {
      hasJoined = await EventJoin.hasJoined(userId, event._id, occurrenceStart);
    } else {
      inWaitlist = await Waitlist.isInWaitlist(userId, event._id);
      // Also check if accepted from waitlist (now in participants)
      if (!inWaitlist) {
        hasJoined = await EventJoin.hasJoined(userId, event._id, occurrenceStart);
      }
    }

    res.status(200).json({
      success: true,
      data: {
        hasJoined,
        inWaitlist,
        IsPrivateEvent: isPrivate,
        occurrenceStart: occurrenceStart,
      },
    });
  } catch (error) {
    next(error);
  }

 
};

 /**
 * @desc    Organiser sends a manual update/reminder to all attendees (in-app)
 * @route   POST /api/events/:eventId/notify-attendees
 * @access  Private (Creator or Superadmin)
 */
const notifyAttendees = async (req, res, next) => {
  try {
    const { eventId } = req.params;
    const senderId = req.user.id;       // mongo ObjectId string
    const senderType = req.user.userType;

    // Validate eventId format
    const validation = validateEventId(eventId);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: validation.error,
        eventId,
      });
    }

    // Find event (supports E44 or mongoId)
    const event = await findEventById(eventId);
    if (!event) {
      return res.status(404).json({
        success: false,
        error: `Event not found with ID: ${eventId}`,
        eventId,
      });
    }

    const requestedOccurrenceStart = req.body.occurrenceStart || req.query.occurrenceStart || null;
const isRecurring = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;

if (isRecurring && !requestedOccurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'occurrenceStart is required for recurring events',
  });
}

const occurrenceStart = normalizeIso(requestedOccurrenceStart || event.eventDateTime);

if (!occurrenceStart) {
  return res.status(400).json({
    success: false,
    error: 'Invalid occurrenceStart',
  });
}

    // Permission: creator or superadmin
    const isCreator = senderId === event.creatorId?.toString();
    const isSuperadmin = senderType === 'superadmin';

    if (!isCreator && !isSuperadmin) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized. Only the event creator can notify attendees.',
      });
    }

    // Optional: if you want ONLY organiser/superadmin to send
    if (!isSuperadmin && senderType !== 'organiser') {
      return res.status(403).json({
        success: false,
        error: 'Only organisers can send attendee reminders',
      });
    }

    const organiserName =
      req.user.communityName || req.user.fullName || 'Organiser';

    // Defaults (can be overridden by req.body)
    const title =
      (typeof req.body?.title === 'string' && req.body.title.trim()) ||
      `${organiserName} has sent you some updates.`;

    const message =
      (typeof req.body?.message === 'string' && req.body.message.trim()) ||
      `Reminder for "${event.eventName || 'your event'}".`;

    // Get ALL attendee userIds
    const attendeeIds = await EventJoin.getAllParticipantUserIds(event._id, occurrenceStart);

    if (!attendeeIds.length) {
      return res.status(200).json({
        success: true,
        message: 'No attendees found to notify',
        data: { sentCount: 0, attendees: 0 },
      });
    }

    // Create notifications
    let sentCount = 0;
    let skippedSelf = 0;
    const pushTokens = []; // collect FCM tokens for batch push

    for (const recipientObjectId of attendeeIds) {
      const recipientId = recipientObjectId.toString();

      // Skip organiser if they joined
      if (recipientId === senderId) {
        skippedSelf++;
        continue;
      }

      try {
        // IMPORTANT:
        // Include organiserId + eventId keys so your existing player notifications enrichment works.
        await Notification.create(
          recipientId,
          'event_update', // new type
          title,
          message,
          {
            organiserId: senderId,
  eventId: event._id.toString(),
  eventSeqId: event.eventId,
  eventName: event.eventName,
  occurrenceStart: occurrenceStart,
  eventDateTime: occurrenceStart || event.eventDateTime || null,
  eventLocation: event.eventLocation || null,
          }
        );
        sentCount++;

        // Collect FCM token for batch push
        try {
          const recipientUser = await User.findById(recipientId);
          if (recipientUser && recipientUser.fcmToken) {
            pushTokens.push(recipientUser.fcmToken);
          }
        } catch (_) { /* non-fatal */ }

      } catch (err) {
        console.error('notifyAttendees: failed for', recipientId, err);
      }
    }

    // Send batch push to all attendees with FCM tokens
    if (pushTokens.length > 0) {
      sendPushToMany({
        tokens: pushTokens,
        title,
        body: message,
        data: {
          type: 'event_update',
          eventId: event._id.toString(),
          eventSeqId: event.eventId ? String(event.eventId) : '',
        },
      }).catch(err => console.error('[PUSH] buzz batch failed:', err.message));
    }

    return res.status(200).json({
      success: true,
      message: 'Update sent to attendees',
      data: {
        eventId: event.eventId,
        mongoId: event._id.toString(),
        attendees: attendeeIds.length,
        occurrenceStart: occurrenceStart,
        sentCount,
        skippedSelf,
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  joinEvent,
  leaveEvent,
  getParticipants,
  removeParticipant,
  getJoinStatus,
  notifyAttendees,
};

