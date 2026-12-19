const express = require('express');
const router = express.Router();
const bookingController = require('../controllers/booking/booking.controller');
const addGuestsController = require('../controllers/booking/addGuests.controller');
const { protect } = require('../middleware/auth');
const { parseFormData } = require('../middleware/formDataParser');

/**
 * BOOKING ROUTES
 */

/**
 * Book event (creates booking and initiates Stripe payment for paid events)
 * 
 * POST /api/bookings/book-event/:eventId?promoCode=SUMMER20
 * 
 * Headers:
 *   Authorization: Bearer <token>
 *   Content-Type: application/json (optional)
 * 
 * URL Params:
 *   - eventId: Event ID (e.g., "E1", "E2")
 * 
 * Query Params (optional):
 *   - promoCode: Promo code string (optional)
 * 
 * Request Body (optional):
 *   {
 *     "promoCode": "SUMMER20"  // Optional, can also be in query params
 *   }
 * 
 * Response for Free Events (price = 0):
 *   {
 *     "success": true,
 *     "message": "Free event booked successfully",
 *     "data": {
 *       "booking": { "bookingId": "booking1", "status": "booked", ... },
 *       "isFreeEvent": true,
 *       "paymentRequired": false
 *     }
 *   }
 * 
 * Response for Paid Events (price > 0):
 *   {
 *     "success": true,
 *     "message": "Booking created. Please complete payment.",
 *     "data": {
 *       "booking": { "bookingId": "booking2", "status": "pending", ... },
 *       "paymentIntent": { "id": "pi_xxx", "clientSecret": "...", ... },
 *       "payment": { "paymentId": "PAY1", ... },
 *       "publishableKey": "pk_test_...",
 *       "isFreeEvent": false,
 *       "paymentRequired": true
 *     }
 *   }
 * 
 * Note: 
 *   - userId is automatically picked from logged-in user (no need to send)
 *   - For paid events, frontend should use paymentIntent.clientSecret with Stripe
 *   - After payment, call /api/payments/verify to confirm booking
 */
router.post('/book-event/:eventId', protect, parseFormData, bookingController.bookEvent);

/**
 * Get pending bookings
 * GET /api/bookings/pending?page=1&limit=20
 * Headers: Authorization: Bearer <token>
 */
router.get('/pending', protect, bookingController.getPendingBookings);

/**
 * Get booked (confirmed) bookings
 * GET /api/bookings/booked?page=1&limit=20
 * Headers: Authorization: Bearer <token>
 */
router.get('/booked', protect, bookingController.getBookedBookings);

/**
 * Get all bookings (with optional status filter)
 * GET /api/bookings?status=pending|booked|cancelled&page=1&limit=20
 * Headers: Authorization: Bearer <token>
 */
router.get('/', protect, bookingController.getAllBookings);

/**
 * Cancel a booking (pending or booked) before event starts
 * POST /api/bookings/:bookingId/cancel
 * Headers: Authorization: Bearer <token>
 * 
 * Allows cancellation of:
 * - Pending bookings (anytime)
 * - Booked bookings (only before event starts)
 * 
 * For booked bookings, user will be removed from EventJoin upon cancellation.
 */
router.post('/:bookingId/cancel', protect, bookingController.cancelBooking);

/**
 * ADD GUESTS AFTER BOOKING (see add-guests-after-booking-plan.md)
 *
 * GET    /api/bookings/:bookingId/add-guests?seats=2&promoCodes=A,B   party overview; with seats: spots + quote
 * POST   /api/bookings/:bookingId/add-guests/request                  ask the organiser to approve (private / approval events)
 *        body: { seats, guestInfo: [{ name, phone? }] }
 * POST   /api/bookings/:bookingId/add-guests/request/cancel           withdraw the open request
 * POST   /api/bookings/:bookingId/add-guests                          pay for / confirm the guests (creates an add-on booking)
 *        body: { seats, guestInfo: [{ name, phone? }], promoCodes?, requestId?, paymentMethod? }
 * PATCH  /api/bookings/:bookingId/guests/:guestId                     edit a guest { name?, phone? }
 * DELETE /api/bookings/:bookingId/guests/:guestId                     remove a guest (refund per the event's policy)
 * An add-on booking id is accepted wherever :bookingId is: it resolves to the player's original booking.
 */
router.get('/:bookingId/add-guests', protect, addGuestsController.getAddGuestsInfo);
router.post('/:bookingId/add-guests/request', protect, parseFormData, addGuestsController.requestAddGuests);
router.post('/:bookingId/add-guests/request/cancel', protect, addGuestsController.cancelAddGuestsRequest);
router.post('/:bookingId/add-guests', protect, parseFormData, addGuestsController.addGuests);
router.patch('/:bookingId/guests/:guestId', protect, parseFormData, addGuestsController.updateGuestAsPlayer);
router.delete('/:bookingId/guests/:guestId', protect, addGuestsController.removeGuestAsPlayer);

/**
 * Get booking details by ID
 * GET /api/bookings/:bookingId
 * Headers: Authorization: Bearer <token>
 */
router.get('/:bookingId', protect, bookingController.getBookingDetails);

module.exports = router;
