const Booking = require('../../models/Booking');
const { getPaginationParams, createPaginationResponse } = require('../../utils/pagination');

/**
 * @desc    Get pending bookings
 * @route   GET /api/bookings/pending?page=1&limit=20
 * @access  Private
 */
const getPendingBookings = async (req, res, next) => {
  try {
    const userId = req.user.id; // MongoDB ObjectId
    const { page, perPage, skip } = getPaginationParams(req.query.page, req.query.limit || 20);

    // Get pending bookings for user
    const bookings = await Booking.findByUser(userId, 'pending', perPage, skip);

    // Batch-fetch all events in ONE query (was N Event.findById calls — N+1)
    const { getEventsByIds } = require('../../utils/batchLoad');
    const _eventMap = await getEventsByIds(bookings.map((b) => b.eventId));

    // Get event details for each booking
    const bookingsWithDetails = await Promise.all(
      bookings.map(async (booking) => {
        const event = _eventMap.get(String(booking.eventId));
        return {
          bookingId: booking.bookingId,
          kind: booking.kind || 'primary', // 'addon' = guests added after booking
          parentBookingId: booking.parentBookingId ? String(booking.parentBookingId) : null,
          addedSeats: booking.addedSeats || 0,
          event: event ? {
            eventId: event.eventId,
            eventTitle: event.gameTitle,
            eventName: event.eventName,
            eventDateTime: event.eventDateTime,
            eventLocation: event.eventLocation,
            eventImages: event.eventImages || event.gameImages || [],
          } : null,
          status: booking.status,
          amount: booking.amount,
          discountAmount: booking.discountAmount,
          finalAmount: booking.finalAmount,
          promoCode: booking.promoCode,
          paymentIntentId: booking.paymentIntentId,
          createdAt: booking.createdAt,
        };
      })
    );

    // Get total count for pagination
    const total = await Booking.countByUser(userId, 'pending');

    res.status(200).json({
      success: true,
      data: {
        bookings: bookingsWithDetails,
        pagination: createPaginationResponse(total, page, perPage),
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = getPendingBookings;
