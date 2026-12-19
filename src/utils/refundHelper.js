/**
 * Calculates refundable amount (excluding 5% VAT) for a booking/payment.
 *
 * Pricing model:
 * - baseAmount = event price * guestsCount
 * - finalAmountBeforeVat = baseAmount - discountAmount
 * - vatAmount = 5% of baseAmount (the event price), not of the discounted price: e.g. 100 AED, 20% code -> 80 + 5 VAT = 85
 * - totalCharged (finalAmount) = finalAmountBeforeVat + vatAmount
 *
 * When refunding:
 * - 5% VAT is non-refundable.
 * - refundAmount = finalAmountBeforeVat (base booking price minus promo discount).
 * - vatAmount = retained VAT amount.
 *
 * @param {Object} payment - Payment document or object
 * @param {Object} [booking] - Booking document or object (optional fallback)
 * @returns {{ refundAmount: number, vatAmount: number, refundAmountInCents: number, totalCharged: number }}
 */
function calculateRefundWithoutVat(payment, booking = null) {
  const totalCharged = Number(payment?.finalAmount ?? booking?.finalAmount ?? payment?.amount ?? booking?.amount ?? 0);
  if (totalCharged <= 0) {
    return { refundAmount: 0, vatAmount: 0, refundAmountInCents: 0, totalCharged: 0 };
  }

  const baseAmount = payment?.amount ?? booking?.amount;
  const discount = Number(payment?.discountAmount ?? booking?.discountAmount ?? 0);

  let preVatAmount;
  if (baseAmount !== undefined && baseAmount !== null) {
    preVatAmount = Math.max(0, Number(baseAmount) - discount);
  } else {
    // If base amount is not recorded, derive from totalCharged / 1.05
    preVatAmount = Math.round((totalCharged / 1.05) * 100) / 100;
  }

  // Ensure preVatAmount does not exceed totalCharged
  preVatAmount = Math.min(preVatAmount, totalCharged);
  const vatAmount = Math.max(0, Math.round((totalCharged - preVatAmount) * 100) / 100);
  const refundAmount = Math.round(preVatAmount * 100) / 100;
  const refundAmountInCents = Math.round(refundAmount * 100);

  return { refundAmount, vatAmount, refundAmountInCents, totalCharged };
}

const toCents = (value) => Math.round(Number(value || 0) * 100);

/**
 * Refund for removing `seats` seats from ONE booking (guest removal), without touching the rest of the booking.
 *
 * Works in integer cents so the sum of per-seat refunds can never exceed what the booking could refund:
 * - per-seat share = floor(refundable-before-VAT / seatsInBooking); the rounding remainder stays with the booking
 *   and is released only by the final remaining-refund (full cancel), never by a single guest removal.
 * - the promo discount is shared equally across the booking's seats (it is already inside refundable-before-VAT).
 * - 5% VAT is non-refundable (same rule as a full cancel).
 *
 * @param {Object} payment            Payment document
 * @param {Object} booking            Booking document (fallback amounts)
 * @param {number} seatsInBooking     Seats this booking paid for (add-on: addedSeats; primary: guestsCount)
 * @param {number} [alreadyRefundedCents=0]  Refund already issued against this payment, in cents
 * @param {number} [seats=1]          Seats being removed now
 * @returns {{ refundAmount: number, refundAmountInCents: number, vatAmount: number }}
 */
function calculateSeatRefund(payment, booking, seatsInBooking, alreadyRefundedCents = 0, seats = 1) {
  const { refundAmountInCents: refundableCents, vatAmount, totalCharged } = calculateRefundWithoutVat(payment, booking);
  const seatCount = Math.max(1, Number(seatsInBooking) || 1);
  if (refundableCents <= 0) {
    return { refundAmount: 0, refundAmountInCents: 0, vatAmount: 0 };
  }
  const perSeatCents = Math.floor(refundableCents / seatCount);
  const room = Math.max(0, refundableCents - Math.max(0, alreadyRefundedCents));
  const cents = Math.max(0, Math.min(perSeatCents * Math.max(1, seats), room));
  const vatShare = totalCharged > 0 ? Math.round(((vatAmount * Math.max(1, seats)) / seatCount) * 100) / 100 : 0;
  return { refundAmount: cents / 100, refundAmountInCents: cents, vatAmount: vatShare };
}

/**
 * What is still refundable on a booking after earlier per-guest refunds (used by a full cancel).
 * @returns {{ refundAmount: number, refundAmountInCents: number, vatAmount: number }}
 */
function calculateRemainingRefund(payment, booking, alreadyRefundedCents = 0) {
  const { refundAmountInCents: refundableCents, vatAmount } = calculateRefundWithoutVat(payment, booking);
  const cents = Math.max(0, refundableCents - Math.max(0, alreadyRefundedCents));
  return { refundAmount: cents / 100, refundAmountInCents: cents, vatAmount };
}

/**
 * Refund for cancelling / removing a whole PRIMARY booking, aware of guests already refunded one by one:
 * - no partial refunds yet: exactly the legacy calculation and idempotency key (`refund_<pi>`), so retries of
 *   an old request still replay the same Stripe refund;
 * - partial refunds exist: only what is still refundable, under a different key (`refund_<pi>_rest`), because
 *   Stripe would otherwise replay the first refund for the reused key.
 * `refundAmountTotal` is the payment's total refunded amount after this refund (for Payment.markRefunded).
 */
function calculatePrimaryRefund(payment, booking = null) {
  const partials = Array.isArray(payment?.partialRefunds) && payment.partialRefunds.length > 0;
  const alreadyCents = partials ? toCents(payment.refundAmount) : 0;
  const base = partials
    ? calculateRemainingRefund(payment, booking, alreadyCents)
    : calculateRefundWithoutVat(payment, booking);
  return {
    ...base,
    refundAmountTotal: Math.round(alreadyCents + base.refundAmountInCents) / 100,
    idempotencyKey: `refund_${payment?.stripePaymentIntentId}${partials ? '_rest' : ''}`,
  };
}

module.exports = {
  calculateRefundWithoutVat,
  calculatePrimaryRefund,
  calculateSeatRefund,
  calculateRemainingRefund,
  toCents,
};
