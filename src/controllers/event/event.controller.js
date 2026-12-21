const Event = require('../../models/Event');
const User = require('../../models/User');
const EventJoin = require('../../models/EventJoin');
const Waitlist = require('../../models/Waitlist');
const Follow = require('../../models/Follow');
const Booking = require('../../models/Booking');
const Payment = require('../../models/Payment');
const { validateEvent, validateEventFilters } = require('../../validators/event.validator');
const { uploadEventMedia } = require('../../middleware/eventUpload');
const { findEventById, validateEventId } = require('../../utils/eventHelper');
const eventTiersService = require('../../services/eventTiers.service');
const pricingTiers = require('../../utils/pricingTiers');
const { processEventData, formatEventResponse, calculateEventStatus } = require('../../utils/eventFields');
const { applyEventSelections, resolveEventSponsors } = require('../../utils/eventSelections');
const fs = require('fs');
const EventJoinRequest = require('../../models/EventJoinRequest');
const { getDB } = require('../../config/database');
const { ObjectId } = require('mongodb');

/**
 * @desc    Create a new event
 * @route   POST /api/events
 * @access  Private (Organiser only)
 */
const createEvent = async (req, res, next) => {
  uploadEventMedia(req, res, async (err) => {
    try {
      if (err) {
        return res.status(400).json({
          success: false,
          error: err.message || 'File upload error',
        });
      }

      // Verify user is organiser or super admin
      const { isSuperAdmin } = require('../../middleware/auth');
      if (req.user.userType !== 'organiser' && !isSuperAdmin(req)) {
        return res.status(403).json({
          success: false,
          error: 'Only organisers can create events',
          userType: req.user.userType,
        });
      }

      // Get user details for event creation
      const user = await User.findById(req.user.id);
      if (!user) {
        return res.status(404).json({
          success: false,
          error: 'User not found',
        });
      }

      // Normalize 'eventFrequency[]' bracket key to 'eventFrequency' so validators
      // and processEventData can find it under the expected property name.
      if (req.body['eventFrequency[]'] && !req.body.eventFrequency) {
        req.body.eventFrequency = req.body['eventFrequency[]'];
      }

      // Validate input
      const validation = validateEvent(req.body);
      if (!validation.isValid) {
        return res.status(400).json({
          success: false,
          error: validation.errors,
        });
      }

      // Sponsors / WhatsApp groups to show on this event: must be the organiser's own, max 2 each
      const selectionError = applyEventSelections(req.body, user);
      if (selectionError) {
        return res.status(400).json({
          success: false,
          error: selectionError,
        });
      }

      // Validate image count (optional, but if provided, max 5 images)
      const imageFiles = req.files?.eventImage || req.files?.game_image;
      if (imageFiles) {
        const imageCount = Array.isArray(imageFiles) ? imageFiles.length : 1;
        if (imageCount > 5) {
          return res.status(400).json({
            success: false,
            error: 'Maximum 5 images allowed. Please upload 5 or fewer images.',
            provided: imageCount,
            maxAllowed: 5,
          });
        }
      }

      // Get organiser's full name automatically
      const organiserFullName = user.fullName || req.body.eventCreatorName?.trim() || 'Unknown Organiser';
      const organiserEmail = user.email || null;
      const organiserProfilePic = user.profilePic || null;

      // Process event images (optional - up to 5 images allowed)
      // Support both old field name (game_image) and new field name (eventImage)
      // Use S3 URLs from req.files
      let eventImages = [];

      if (imageFiles) {
        if (Array.isArray(imageFiles)) {
          // Limit to maximum 5 images
          const imagesToProcess = imageFiles.slice(0, 5);
          // Use S3 location (public URL) instead of local path
          eventImages = imagesToProcess.map((file) => file.location);

          // Warn if more than 5 images were provided
          if (imageFiles.length > 5) {
            console.warn(`More than 5 images provided. Only the first 5 images will be used.`);
          }
        } else {
          // Handle single file (backward compatibility)
          // Use S3 location (public URL) instead of local path
          eventImages = [imageFiles.location];
        }
      }
      // If no images provided, eventImages will remain an empty array (optional)

      // Prepare event data using centralized function
      const organiserData = {
        fullName: organiserFullName,
        email: organiserEmail,
        profilePic: organiserProfilePic,
      };

      const processedData = processEventData(req.body, organiserData);

      // Price tiers: validated here; they decide the event's capacity and price (see utils/pricingTiers.js)
      delete processedData.pricingTiers;
      try {
        Object.assign(processedData, eventTiersService.prepareTiersForCreate(req.body.pricingTiers, processedData.eventDateTime));
      } catch (tierError) {
        if (tierError instanceof eventTiersService.EventTiersError) {
          return res.status(400).json({ success: false, error: tierError.errors, code: tierError.code });
        }
        throw tierError;
      }

      // Handle draft saving - if eventSavedraft is true, save as draft but don't make it live
      // The processEventData function already handles this, but we ensure it's set correctly
      if (req.body.eventSavedraft === 'true' || req.body.eventSavedraft === true ||
        req.body.eventSaveDraft === 'true' || req.body.eventSaveDraft === true) {
        processedData.eventStatus = 'draft';
      }

      // Process event video (optional)
      // Support both old field name (game_video) and new field name (eventVideo)
      // Use S3 URL from req.files
      let eventVideo = null;
      const videoFile = req.files?.eventVideo || req.files?.game_video;
      if (videoFile) {
        const video = Array.isArray(videoFile) ? videoFile[0] : videoFile;
        // Use S3 location (public URL) instead of local path
        eventVideo = video.location;
      }

      // Set timestamps for event creation
      const now = new Date();

      const eventData = {
        creatorId: req.user.id,
        ...processedData,
        gameImages: eventImages, // Store in gameImages for backward compatibility
        gameVideo: eventVideo, // Store in gameVideo for backward compatibility
        eventImages: eventImages, // Store in eventImages (max 5 images, optional)
        eventVideo: eventVideo, // Store in eventVideo (optional)
        createdAt: now, // Timestamp for creation
        updatedAt: now, // Timestamp for last update
      };

      // -----------------------------------------------------------------------
      // Recurring event batch generation
      // If the request specifies a weekly or daily frequency with recurrenceWeeks,
      // generate m×n discrete standalone events instead of one recurring document.
      // -----------------------------------------------------------------------
      // Support both 'eventFrequency' and 'eventFrequency[]' FormData keys.
      // Multer stores repeated append('eventFrequency[]', v) under req.body['eventFrequency[]'],
      // NOT req.body.eventFrequency, so we check both to be safe.
      const rawFrequency =
        req.body.eventFrequency ||
        req.body['eventFrequency[]'] ||
        [];
      const frequencyArray = Array.isArray(rawFrequency) ? rawFrequency : [rawFrequency];
      const recurrenceWeeks = Math.min(Math.max(parseInt(req.body.recurrenceWeeks || 4, 10) || 4, 1), 4);

      const isWeekly = frequencyArray.includes('weekly');
      const isDaily = frequencyArray.includes('daily');
      const isRecurring = isWeekly || isDaily;

      if (isRecurring && eventData.eventDateTime) {
        // Parse selected weekday indices from the frequency array (e.g., 'mon' → 1)
        const DAY_ABBREVS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
        const selectedDays = isWeekly
          ? frequencyArray
            .filter((f) => DAY_ABBREVS.includes(f.toLowerCase()))
            .map((f) => DAY_ABBREVS.indexOf(f.toLowerCase()))
            .sort((a, b) => a - b)
          : []; // daily: no specific days needed

        // Compute the event duration in ms (for setting end time on each occurrence)
        const baseStart = new Date(eventData.eventDateTime);
        const baseEnd = eventData.eventEndDateTime ? new Date(eventData.eventEndDateTime) : null;
        const durationMs = baseEnd ? baseEnd.getTime() - baseStart.getTime() : 60 * 60 * 1000; // default 1h

        /**
         * Generate all occurrence start dates.
         * For weekly: iterate over m weeks (0..m-1), then over each selected weekday.
         *   Find the first occurrence of that weekday ON OR AFTER baseStart (within that week offset).
         * For daily: generate one occurrence per day for (m * 7) days starting from baseStart.
         */
        const occurrenceDates = [];

        if (isWeekly && selectedDays.length > 0) {
          // For each selected weekday, find the first occurrence on or after baseStart,
          // then advance by 7 days for each subsequent week.
          for (const targetDay of selectedDays) {
            let daysAhead = (targetDay - baseStart.getDay() + 7) % 7;
            // If the base date IS on this weekday and it's week 0, include it (daysAhead = 0).
            // For subsequent weeks, add 7 * weekIndex.
            for (let week = 0; week < recurrenceWeeks; week++) {
              const d = new Date(baseStart);
              d.setDate(baseStart.getDate() + daysAhead + (week * 7));
              d.setHours(baseStart.getHours(), baseStart.getMinutes(), 0, 0);
              occurrenceDates.push(d);
            }
          }
          // Sort chronologically
          occurrenceDates.sort((a, b) => a - b);

        } else if (isDaily) {
          // Daily: one event per day for recurrenceWeeks * 7 days from baseStart
          const totalDays = recurrenceWeeks * 7;
          for (let i = 0; i < totalDays; i++) {
            const d = new Date(baseStart);
            d.setDate(baseStart.getDate() + i);
            occurrenceDates.push(d);
          }
        }

        if (occurrenceDates.length === 0) {
          // Fallback to single event if we couldn't compute any occurrences
          const event = await Event.create(eventData);
          if (eventData.pricingTiers) {
            await eventTiersService.rememberTiers(req.user.id, eventData.pricingTiers);
            await eventTiersService.seedOccupancy(event);
          }
          return res.status(201).json({
            success: true,
            message: 'Event created successfully',
            data: { event: formatEventResponse(event) },
          });
        }

        // Generate unique IDs for all occurrences (sequential, collision-safe)
        const { getNextUniqueEventId } = require('../../utils/idManager');
        const db = getDB();
        const eventsCollection = db.collection('events');

        const batchDocs = [];
        for (const occStart of occurrenceDates) {
          const { eventId } = await getNextUniqueEventId();
          const occEnd = new Date(occStart.getTime() + durationMs);
          const offsetMs = occStart.getTime() - baseStart.getTime();

          let occRegStart = eventData.eventRegistrationStartTime;
          if (occRegStart && !isNaN(new Date(occRegStart).getTime())) {
            occRegStart = new Date(new Date(occRegStart).getTime() + offsetMs);
          }

          let occRegEnd = eventData.eventRegistrationEndTime;
          if (occRegEnd && !isNaN(new Date(occRegEnd).getTime())) {
            occRegEnd = new Date(new Date(occRegEnd).getTime() + offsetMs);
          }

          const docData = {
            ...eventData,
            eventId,
            eventDateTime: occStart,
            eventEndDateTime: occEnd,
            eventRegistrationStartTime: occRegStart,
            eventRegistrationEndTime: occRegEnd,
            // Standalone event — no frequency marker, no occurrenceStart needed for joins
            eventFrequency: [],
            eventStatus: calculateEventStatus(occStart),
            // each copy is its own event: an early bird ends as long before ITS start as the original did
            ...(eventData.pricingTiers ? { pricingTiers: eventTiersService.shiftTierDates(eventData.pricingTiers, offsetMs) } : {}),
          };

          const eventInstance = new Event(docData);
          eventInstance.createdAt = now;
          eventInstance.updatedAt = now;

          batchDocs.push(eventInstance);
        }

        // Batch insert
        await eventsCollection.insertMany(batchDocs);
        if (eventData.pricingTiers) {
          await eventTiersService.rememberTiers(req.user.id, eventData.pricingTiers);
          await Promise.all(batchDocs.map((doc) => eventTiersService.seedOccupancy(doc)));
        }

        // Increment organiser events count by the number of created events
        await Event.updateEventsCount(req.user.id, batchDocs.length);

        return res.status(201).json({
          success: true,
          message: `${batchDocs.length} recurring event${batchDocs.length > 1 ? 's' : ''} created successfully`,
          data: {
            eventsCreated: batchDocs.length,
            recurrenceWeeks,
            events: batchDocs.map(formatEventResponse),
          },
        });
      }

      // -----------------------------------------------------------------------
      // Non-recurring: create a single event (original path)
      // -----------------------------------------------------------------------
      const event = await Event.create(eventData);
      if (eventData.pricingTiers) {
        await eventTiersService.rememberTiers(req.user.id, eventData.pricingTiers);
        await eventTiersService.seedOccupancy(event);
      }

      res.status(201).json({
        success: true,
        message: eventData.eventStatus === 'draft' ? 'Event saved as draft successfully' : 'Event created successfully',
        data: {
          event: formatEventResponse(event),
        },
      });
    } catch (error) {
      // Files are already uploaded to S3, no need to delete
      next(error);
    }
  });
};


/**
 * @desc    Get event details
 * @route   GET /api/events/:eventId
 * @access  Public
 */
const getEventDetails = async (req, res, next) => {
  try {
    const { eventId } = req.params;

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
        error: `Event not found with ID: ${eventId}. Please check if the event exists.`,
        eventId: eventId,
        suggestion: 'Use GET /api/events/all to see all available events.',
      });
    }

    // If event is a draft, only the creator can view it
    if (event.status === 'draft') {
      if (!req.user || req.user.id !== event.creatorId.toString()) {
        return res.status(404).json({
          success: false,
          error: 'Event not found',
          eventId: eventId,
          message: 'Draft events are only visible to their creators.',
        });
      }
    }

    // Use MongoDB ObjectId from found event for database operations
    const mongoEventId = event._id;

    // Support both old and new field names for backward compatibility
    const isPrivate = event.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event.visibility === 'private');
    const approvalRequired = event.eventApprovalRequired === true || event.eventApprovalReq === true;
    const maxGuest = event.eventMaxGuest !== undefined ? event.eventMaxGuest : (event.gameSpots || 0);

    // Get actual booked participants count (more accurate than eventTotalAttendNumber)
    const isRecurringEvent = Array.isArray(event.eventFrequency) && event.eventFrequency.length > 0;
    const occurrenceQuery = req.query.occurrenceStart || (isRecurringEvent ? event.eventDateTime : null);
    const isOrganiserViewer = !!req.user && req.user.id === event.creatorId.toString();
    const simpleFlow = !isPrivate && !approvalRequired;

    // Price tiers: ready-to-render tiers (status, spots left, what THIS player may still book). One read of the
    // seat-counter document (plus the player's own join).
    const readTiers = async () => {
      if (!pricingTiers.hasTiers(event)) return { tiers: [], organiserTiers: null };
      const tierOccurrence = req.query.occurrenceStart || event.eventDateTime || null;
      const [occupancy, myJoin] = await Promise.all([
        EventJoin.getOccupancy(mongoEventId, tierOccurrence),
        req.user ? EventJoin.getJoin(req.user.id, mongoEventId, tierOccurrence) : null,
      ]);
      const tiers = pricingTiers.buildPublicTiers(event, occupancy, new Date(), myJoin && myJoin.tierSeats);
      // the organiser also gets every tier as stored (closed ones too) with what each has sold, to edit them
      const organiserTiers = isOrganiserViewer
        ? event.pricingTiers.map((t) => ({ ...t, sold: Number(occupancy && occupancy.tiers && occupancy.tiers[t.tierId]) || 0 }))
        : null;
      return { tiers, organiserTiers };
    };

    // Everything the signed-in player's status needs. These reads do not depend on each other (or on the
    // seat counts), so they run together; the status itself is worked out afterwards from the results.
    const readPlayerState = async () => {
      const db = getDB();
      const userObjectId = new ObjectId(req.user.id);
      const [hasJoined, paymentDone, joinRecord, paymentInfo, waitlistItem, inWaitlist, activeReq] = await Promise.all([
        EventJoin.hasJoined(req.user.id, mongoEventId),
        // a confirmed booking (best effort: a failed read counts as not paid, as before)
        db.collection('bookings')
          .findOne({ userId: userObjectId, eventId: mongoEventId, status: 'booked' })
          .then((booked) => !!booked)
          .catch(() => false),
        db.collection('eventJoins')
          .findOne({ userId: userObjectId, eventId: mongoEventId })
          .catch((joinError) => {
            console.error('Error fetching join record:', joinError);
            return null;
          }),
        (async () => {
          try {
            // the player's newest booking for this event, then its payment
            const related = await db.collection('bookings').findOne(
              { userId: userObjectId, eventId: mongoEventId },
              { sort: { createdAt: -1 } }
            );
            if (!related) return { related: null };
            const eventPrice = event.eventPricePerGuest || event.gameJoinPrice || 0;
            let payment = null;
            let paymentFailed = false;
            if (eventPrice > 0 && related.paymentId) {
              try {
                payment = await Payment.findById(related.paymentId);
              } catch (paymentError) {
                console.error('Error fetching payment details:', paymentError);
                paymentFailed = true;
              }
            }
            return { related, payment, paymentFailed };
          } catch (paymentError) {
            // If there's an error fetching payment details, just log it and continue
            console.error('Error fetching payment details:', paymentError);
            return null;
          }
        })(),
        simpleFlow
          ? db.collection('waitlist').findOne({ userId: userObjectId, eventId: mongoEventId })
          : null,
        simpleFlow ? null : Waitlist.isInWaitlist(req.user.id, mongoEventId),
        simpleFlow ? null : EventJoinRequest.findActiveByUserAndEvent(req.user.id, mongoEventId),
      ]);
      return { hasJoined, paymentDone, joinRecord, paymentInfo, waitlistItem, inWaitlist, activeReq };
    };

    const [creator, [participantsCount, participants], [waitlistCount, waitlist], tierData, playerState] = await Promise.all([
      // creator/organiser details (only required fields are used below)
      User.findById(event.creatorId),
      // participants are hidden on private events, except from their creator
      !isPrivate || isOrganiserViewer
        ? Promise.all([
          EventJoin.getParticipantCount(mongoEventId, occurrenceQuery),
          EventJoin.getEventParticipants(mongoEventId, occurrenceQuery, 50, 0), // first 50 participants
        ])
        : [0, []],
      // waitlist (for private or approval-required events when user is creator)
      (isPrivate || approvalRequired) && isOrganiserViewer
        ? Promise.all([Waitlist.getWaitlistCount(mongoEventId), Waitlist.getEventWaitlist(mongoEventId, 50, 0)])
        : [0, []],
      readTiers(),
      req.user ? readPlayerState() : null,
    ]);

    let creatorData = null;
    if (creator && creator.userType === 'organiser') {
      creatorData = {
        userId: creator.userId,
        email: creator.email,
        profilePic: creator.profilePic,
        fullName: creator.fullName,
        communityName: creator.communityName,
        eventsCreated: creator.eventsCreated || 0,
        totalAttendees: creator.totalAttendees || 0,
        instagramLink: creator.instagramLink || creator.instagram_link || null,
        mobileNumber: creator.mobileNumber || creator.whatsappNumber || null,
      };
    }

    // Calculate exact spots information from true participant count
    const spotsBooked = participantsCount;
    let spotsFull = spotsBooked >= maxGuest;
    let availableSpots = Math.max(0, maxGuest - spotsBooked);
    // A tiered event is full when no tier can be bought any more (an early bird that ended with seats left
    // over does not keep it open), and only the seats that can still be bought are available
    if (tierData.tiers.length > 0) {
      const tiered = pricingTiers.tieredAvailability(tierData.tiers, availableSpots);
      spotsFull = tiered.isFull;
      availableSpots = tiered.isFull ? 0 : tiered.seatsLeft;
    }
    const spotsLeft = availableSpots;

    // Get user's join status if authenticated (also exposed as userStatus)
    let userJoinStatus = null;
    let isJoined = null;
    let isPending = null;
    let isLeave = null;
    if (req.user) {
      const { hasJoined, paymentDone, waitlistItem, inWaitlist: privateInWaitlist, activeReq } = playerState;
      // If request accepted but payment not done yet, treat as not joined. Fully joined = joined AND payment
      // done if the event has a price.
      const joinedAfterPayment = hasJoined && (event.gameJoinPrice ? paymentDone : true);

      if (simpleFlow) {
        const inWaitlist = waitlistItem && waitlistItem.status === 'pending';
        const isAcceptedWaitlist = waitlistItem && waitlistItem.status === 'accepted';
        const isAcceptedButUnpaid = isAcceptedWaitlist && !joinedAfterPayment;

        userJoinStatus = {
          hasJoined: joinedAfterPayment,
          inWaitlist,
          canJoin: !joinedAfterPayment && !spotsFull && !inWaitlist && !isAcceptedWaitlist,
          action: joinedAfterPayment
            ? 'joined'
            : isAcceptedButUnpaid
              ? 'payment-pending'
              : inWaitlist
                ? 'requested'
                : spotsFull
                  ? 'join-waitlist'
                  : 'join',
        };
        isJoined = joinedAfterPayment;
        isPending = !joinedAfterPayment && (inWaitlist || isAcceptedButUnpaid);
        isLeave = !joinedAfterPayment && !inWaitlist && !isAcceptedWaitlist;
      } else {
        // Private or approval-required event
        // isPending should be true if:
        // - User has NOT fully joined (payment not done), AND
        // - User has an active request (pending or accepted) OR is in waitlist
        const hasActiveRequest = !!activeReq;
        const isAcceptedButUnpaid = activeReq?.status === 'accepted' && !joinedAfterPayment;

        userJoinStatus = {
          hasJoined: joinedAfterPayment,
          inWaitlist: privateInWaitlist,
          hasRequest: hasActiveRequest,
          requestStatus: activeReq?.status || null,
          canRequest: !joinedAfterPayment && !privateInWaitlist && !hasActiveRequest,
          action: joinedAfterPayment
            ? 'joined'
            : isAcceptedButUnpaid
              ? 'payment-pending'
              : (privateInWaitlist || hasActiveRequest)
                ? 'requested'
                : 'request-join',
        };

        // isJoined: true only if user has joined AND payment is done (if event has price)
        isJoined = joinedAfterPayment;
        isPending = !joinedAfterPayment && (privateInWaitlist || hasActiveRequest);
        isLeave = !joinedAfterPayment && !privateInWaitlist && !hasActiveRequest;
      }
    } else {
      // Not authenticated - show appropriate action based on visibility
      userJoinStatus = {
        action: !isPrivate && !approvalRequired ? (spotsFull ? 'join-waitlist' : 'join') : 'request-join',
        requiresAuth: true,
      };
      isJoined = false;
      isPending = false;
      isLeave = false;
    }

    // Get payment details if user is authenticated and has a booking for this event
    let paymentStatus = 'not_required'; // Default for free events or events without payment
    let paymentDetails = null;
    let bookingDetails = null;

    if (req.user && playerState && playerState.paymentInfo) {
      const { related: relatedBooking, payment, paymentFailed } = playerState.paymentInfo;
      const eventPrice = event.eventPricePerGuest || event.gameJoinPrice || 0;

      if (relatedBooking) {
        bookingDetails = {
          bookingId: relatedBooking.bookingId,
          status: relatedBooking.status, // pending/booked/cancelled/failed
          joinedAt: null,
        };
        const joinRecord = playerState.joinRecord;
        if (isJoined && joinRecord) {
          bookingDetails.joinedAt = joinRecord.joinedAt || joinRecord.createdAt;
        }

        if (paymentFailed) {
          // payment could not be read: keep the default status
        } else if (eventPrice > 0 && relatedBooking.paymentId) {
          if (payment) {
            // Map payment status to user-friendly values
            const paymentStatusMap = {
              'pending': 'pending',
              'success': 'done',
              'failed': 'cancelled',
              'refunded': 'cancelled'
            };

            paymentStatus = paymentStatusMap[payment.status] || payment.status;

            paymentDetails = {
              paymentId: payment.paymentId,
              amount: payment.amount,
              discountAmount: payment.discountAmount || 0,
              finalAmount: payment.finalAmount,
              promoCode: payment.promoCode || null,
              status: payment.status, // Original status from payment
              paymentMethod: payment.paymentMethod || 'stripe',
              createdAt: payment.createdAt,
              updatedAt: payment.updatedAt,
            };
          } else {
            // Payment ID exists but payment not found - might be pending
            paymentStatus = 'pending';
          }
        } else if (eventPrice === 0) {
          // Free event - payment not required, but user has joined
          paymentStatus = 'done';
        } else if (relatedBooking.status === 'booked') {
          // Booking is confirmed but no payment record - likely free event or payment completed
          paymentStatus = 'done';
        } else if (relatedBooking.status === 'pending') {
          // Booking is pending - payment might be pending
          paymentStatus = 'pending';
        } else if (relatedBooking.status === 'cancelled' || relatedBooking.status === 'failed') {
          // Booking is cancelled or failed
          paymentStatus = 'cancelled';
        }
      } else if (eventPrice === 0 && isJoined) {
        // No booking found but user might have joined - free event, no payment needed
        paymentStatus = 'done';
      }
    }

    // Format response to match getAllEvents structure
    const eventData = {
      ...formatEventResponse(event),
      eventApprovalReq: event.eventApprovalReq !== undefined ? event.eventApprovalReq : false,
      eventApprovalRequired: event.eventApprovalRequired !== undefined ? event.eventApprovalRequired : false,
      approvalRequired,
      approvalStatus: approvalRequired ? 'required' : 'not_required',
      creator: creatorData,
      sponsors: resolveEventSponsors(event, creator),
      // which price tier each player holds is only for the organiser
      participants: isOrganiserViewer ? participants : participants.map(({ tierSeats, ...rest }) => rest),
      participantsCount: participantsCount,
      waitlist: waitlist,
      waitlistCount: waitlistCount,
      userJoinStatus: userJoinStatus,
      userStatus: userJoinStatus,
      isJoined,
      isPending,
      isLeave,
      spotsInfo: {
        totalSpots: maxGuest,
        spotsBooked: spotsBooked,
        spotsLeft: spotsLeft,
        spotsFull: spotsFull,
      },
      ...(tierData.tiers.length > 0 || tierData.organiserTiers
        ? { tiers: tierData.tiers, ...(tierData.organiserTiers ? { pricingTiers: tierData.organiserTiers } : {}) }
        : {}),
      availableSpots: availableSpots,
      isFull: spotsFull, // Keep for backward compatibility
      ...(bookingDetails && { booking: bookingDetails }),
      payment: {
        paymentStatus: paymentStatus, // pending/done/cancelled/not_required
        ...(paymentDetails || {}), // Include full payment details if available
      },
    };

    res.status(200).json({
      success: true,
      message: 'Event details retrieved successfully',
      data: {
        event: eventData,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get events with filters
 * @route   GET /api/events
 * @access  Public
 */
const getEvents = async (req, res, next) => {
  try {
    const filters = {
      eventType: req.query.eventType,
      eventCreatorName: req.query.eventCreatorName,
      eventSports: req.query.eventSports,
      IsPrivateEvent: req.query.IsPrivateEvent || req.query.isPrivateEvent,
      eventStatus: req.query.eventStatus || req.query.status,
      startDate: req.query.startDate, // Filter events from this date onwards (ISO format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss)
      endDate: req.query.endDate, // Filter events up to this date (ISO format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss)
      sortBy: req.query.sortBy, // 'date' to sort by eventDateTime, default sorts by createdAt
    };

    // Validate filters
    const filterValidation = validateEventFilters(filters);
    if (!filterValidation.isValid) {
      return res.status(400).json({
        success: false,
        error: filterValidation.errors,
      });
    }

    const limit = parseInt(req.query.limit) || 50;
    const skip = parseInt(req.query.skip) || 0;

    const events = await Event.findWithFilters(filters, limit, skip);

    // Get creator details for each event
    const eventsWithCreators = await Promise.all(
      events.map(async (event) => {
        const creator = await User.findById(event.creatorId);
        return {
          ...formatEventResponse(event),
          creator: creator
            ? {
              userId: creator.userId,
              fullName: creator.fullName,
              profilePic: creator.profilePic,
              communityName: creator.communityName,
              eventsCreated: creator.eventsCreated || 0,
              totalAttendees: creator.totalAttendees || 0,
            }
            : null,
        };
      })
    );

    res.status(200).json({
      success: true,
      data: {
        events: eventsWithCreators,
        limit,
        skip,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get events created by organiser
 * @route   GET /api/events/my-events
 * @access  Private (Organiser only)
 */
const getMyEvents = async (req, res, next) => {
  try {
    const organiserId = req.user.id;

    // Verify user is organiser
    const user = await User.findById(organiserId);
    if (!user || user.userType !== 'organiser') {
      return res.status(403).json({
        success: false,
        error: 'Only organisers can view their events',
      });
    }

    const limit = parseInt(req.query.limit) || 50;
    const skip = parseInt(req.query.skip) || 0;

    const events = await Event.findByCreator(organiserId, limit, skip);

    // Get organiser's email
    const organiserEmail = user.email || null;

    const eventsData = events.map((event) => ({
      ...formatEventResponse(event),
    }));

    res.status(200).json({
      success: true,
      data: {
        events: eventsData,
        limit,
        skip,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get events created by logged-in organiser
 * @route   GET /api/events/organiser/created-events
 * @access  Private (Organiser only)
 */
const getOrganiserCreatedEvents = async (req, res, next) => {
  try {
    const organiserId = req.user.id;

    // Verify user is organiser
    const user = await User.findById(organiserId);
    if (!user || user.userType !== 'organiser') {
      return res.status(403).json({
        success: false,
        error: 'Only organisers can view their created events',
      });
    }

    // Pagination support
    let page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;

    // Get total count for pagination first
    const totalCount = await Event.getEventCount(organiserId);
    const totalPages = Math.ceil(totalCount / limit) || 1;

    // Clamp page to available range
    if (page > totalPages) {
      page = totalPages;
    }
    if (page < 1) {
      page = 1;
    }
    const skip = (page - 1) * limit;

    // Get events created by this organiser
    const events = await Event.findByCreator(organiserId, limit, skip);

    // Format events with full details
    const eventsData = await Promise.all(
      events.map(async (event) => {
        // Get participants count
        let participantsCount = 0;
        const isPrivate = event.IsPrivateEvent !== undefined ? event.IsPrivateEvent : (event.visibility === 'private');

        if (!isPrivate) {
          participantsCount = await EventJoin.getParticipantCount(event._id);
        }

        // Get waitlist count for private events
        let waitlistCount = 0;
        if (isPrivate) {
          waitlistCount = await Waitlist.getWaitlistCount(event._id);
        }

        return {
          ...formatEventResponse(event),
          participantsCount: participantsCount,
          waitlistCount: waitlistCount,
          isCreator: true, // Always true since these are created by the organiser
        };
      })
    );

    res.status(200).json({
      success: true,
      message: 'Organiser created events retrieved successfully',
      data: {
        events: eventsData,
        pagination: {
          total: totalCount,
          totalPages: totalPages,
          currentPage: page,
          limit: limit,
          skip: skip,
          hasMore: skip + limit < totalCount,
          hasPrevious: page > 1,
        },
        organiser: {
          userId: user.userId,
          fullName: user.fullName,
          email: user.email,
          profilePic: user.profilePic,
          eventsCreated: user.eventsCreated || 0,
          totalAttendees: user.totalAttendees || 0,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get event creator profile by eventId
 * @route   GET /api/events/:eventId/creator
 * @access  Public (but shows follow status if authenticated)
 */
const getEventCreatorProfile = async (req, res, next) => {
  try {
    const { eventId } = req.params;
    const authenticatedUserId = req.user?.id; // Optional - user may not be logged in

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
        error: `Event not found with ID: ${eventId}. Please check if the event exists.`,
        eventId: eventId,
        suggestion: 'Use GET /api/events/all to see all available events.',
      });
    }

    // If event is a draft, only the creator can view the creator profile
    if (event.eventStatus === 'draft' || event.status === 'draft') {
      if (!req.user || req.user.id !== event.creatorId.toString()) {
        return res.status(404).json({
          success: false,
          error: 'Event not found',
          eventId: eventId,
          message: 'Draft events are only visible to their creators.',
        });
      }
    }

    // Get creator details
    const creator = await User.findById(event.creatorId);
    if (!creator) {
      return res.status(404).json({
        success: false,
        error: 'Event creator not found',
        eventId: eventId,
      });
    }

    // Prepare creator profile response
    const creatorProfile = {
      userId: creator.userId,
      mongoId: creator._id.toString(),
      userType: creator.userType,
      email: creator.email,
      mobileNumber: creator.mobileNumber,
      profilePic: creator.profilePic,
      isEmailVerified: creator.isEmailVerified || false,
      isMobileVerified: creator.isMobileVerified || false,
      createdAt: creator.createdAt,
      updatedAt: creator.updatedAt,
    };

    // Add type-specific fields
    if (creator.userType === 'player') {
      creatorProfile.fullName = creator.fullName;
      creatorProfile.dob = creator.dob;
      creatorProfile.gender = creator.gender;
      creatorProfile.sport1 = creator.sport1;
      creatorProfile.sport2 = creator.sport2;
      creatorProfile.sports = creator.sports || [];
      creatorProfile.followingCount = creator.followingCount || 0;
    } else if (creator.userType === 'organiser') {
      creatorProfile.fullName = creator.fullName;
      creatorProfile.yourBest = creator.yourBest;
      creatorProfile.communityName = creator.communityName;
      creatorProfile.yourCity = creator.yourCity;
      creatorProfile.sport1 = creator.sport1;
      creatorProfile.sport2 = creator.sport2;
      creatorProfile.sports = creator.sports || [];
      creatorProfile.bio = creator.bio;
      creatorProfile.instagramLink = creator.instagramLink || null;
      creatorProfile.profileVisibility = creator.profileVisibility || 'private';

      // Get actual follower count from follows collection
      const followerCount = await Follow.getFollowerCount(creator._id.toString());
      creatorProfile.followersCount = followerCount;

      creatorProfile.eventsCreated = creator.eventsCreated || 0;
      creatorProfile.totalAttendees = creator.totalAttendees || 0;
      creatorProfile.followingCount = creator.followingCount || 0;

      // If user is authenticated, check if they are following this organiser
      if (authenticatedUserId) {
        const isFollowing = await Follow.isFollowing(authenticatedUserId, creator._id.toString());
        creatorProfile.isFollowing = isFollowing;
      } else {
        creatorProfile.isFollowing = false;
      }

      // Show if organiser can be followed (is public)
      creatorProfile.canFollow = creator.profileVisibility === 'public';
    }

    // Include event information
    const eventInfo = {
      eventId: event.eventId,
      eventTitle: event.eventName || null,
      eventName: event.eventName || null,
      eventCategory: Array.isArray(event.eventSports) && event.eventSports.length > 0 ? event.eventSports[0] : null,
      eventType: event.eventType || null,
      eventDateTime: event.eventDateTime || event.gameStartDate || null,
    };

    res.status(200).json({
      success: true,
      message: 'Event creator profile retrieved successfully',
      data: {
        creator: creatorProfile,
        event: eventInfo,
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createEvent,
  getEventDetails,
  getEvents,
  getMyEvents,
  getOrganiserCreatedEvents,
  getEventCreatorProfile,
};

