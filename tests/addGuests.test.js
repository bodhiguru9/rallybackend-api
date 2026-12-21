/**
 * Add guests after booking (add-on bookings, guest ledger, per-guest refunds, whole-party cancel, approval).
 * Runs against the sandboxed *_test collections with Stripe mocked (tests/setup.js).
 */
jest.mock('../src/services/guestNotification.service', () => ({
  sendGuestsAddedPlayerNotification: jest.fn().mockResolvedValue(null),
  sendGuestsAddedHostNotification: jest.fn().mockResolvedValue(null),
  sendGuestRemovedNotification: jest.fn().mockResolvedValue(null),
  sendGuestRequestToHostNotification: jest.fn().mockResolvedValue(null),
  sendGuestRequestDecisionNotification: jest.fn().mockResolvedValue(null),
}));

const request = require('supertest');
const express = require('express');
const { getDB } = require('../src/config/database');
const Booking = require('../src/models/Booking');
const Payment = require('../src/models/Payment');
const EventJoin = require('../src/models/EventJoin');
const GuestAddRequest = require('../src/models/GuestAddRequest');
const svc = require('../src/services/addGuests.service');
const promoRedemption = require('../src/services/promoRedemption.service');
const { createOrganiser, createPlayer, createPaidEvent, createCode, tokenFor } = require('./promo/helpers');

const app = express();
// Stripe sends the raw body to the webhook, so it is mounted before the JSON parser (as in the real app)
app.post('/api/payments/webhook', express.raw({ type: '*/*' }), require('../src/controllers/payment/webhook.controller').stripeWebhook);
app.use(express.json());
app.use('/api/bookings', require('../src/routes/booking.routes'));
app.post('/api/payments/verify', require('../src/middleware/auth').protect, require('../src/controllers/payment/payment.controller').verifyPayment);
app.use('/api/events', require('../src/routes/event.routes'));

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const stripe = () => svc.getStripe();
const refundCalls = () => stripe().refunds.create.mock.calls;
const iso = (d) => new Date(d).toISOString();

beforeAll(() => {
  // the global stripe mock has no customers.retrieve
  stripe().customers.retrieve = jest.fn().mockResolvedValue({ id: 'cus_x', deleted: false });
});

beforeEach(() => {
  stripe().refunds.create.mockClear();
});

/** A booked player with `guestsCount - 1` named guests: primary booking + payment + join. */
async function makeParty({ price = 100, hoursFromNow = 72, maxGuest = 50, guestsCount = 2, event: existingEvent = null, organiser: org = null } = {}) {
  const organiser = org || (await createOrganiser());
  const player = await createPlayer();
  const event = existingEvent || (await createPaidEvent(organiser, { price, hoursFromNow, maxGuest }));
  // events default to eventOurGuestAllowed=false (the organiser opts in); these tests are about events that allow guests
  await getDB().collection('events').updateOne({ _id: event._id }, { $set: { eventOurGuestAllowed: true } });
  const occ = iso(event.eventDateTime);
  const guestInfo = Array.from({ length: guestsCount - 1 }, (_, i) => ({ name: `Orig Guest ${i + 1}`, phone: '+971500000000' }));
  const amount = price * guestsCount;
  const finalAmount = Math.round(amount * 1.05 * 100) / 100;

  const payment = await Payment.create({
    userId: player._id, eventId: event._id.toString(), parentEventId: event.eventId, occurrenceStart: occ,
    amount, discountAmount: 0, finalAmount, vatAmount: finalAmount - amount,
    stripePaymentIntentId: `pi_primary_${uniq()}`, status: 'success', paymentMethod: 'stripe',
  });
  const booking = await Booking.create({
    userId: player._id, eventId: event._id, parentEventId: event.eventId, occurrenceStart: occ,
    status: 'booked', amount, discountAmount: 0, finalAmount, guestsCount, guestInfo,
    paymentId: payment.paymentId, paymentIntentId: payment.stripePaymentIntentId, bookedAt: new Date(),
  });
  await EventJoin.join(player._id, event._id, occ, { guestsCount, guestInfo, capacityLimit: maxGuest });
  return { organiser, player, event, occ, booking, payment, token: tokenFor(player), orgToken: tokenFor(organiser) };
}

/** A paid, still-pending add-on booking (as if checkout finished) ready for confirmAddOn. */
async function makeAddon(party, names, { price = 100 } = {}) {
  const seats = names.length;
  const amount = price * seats;
  const finalAmount = Math.round(amount * 1.05 * 100) / 100;
  const payment = await Payment.create({
    userId: party.player._id, kind: 'addon', eventId: party.event._id.toString(), parentEventId: party.event.eventId,
    occurrenceStart: party.occ, amount, discountAmount: 0, finalAmount, vatAmount: finalAmount - amount,
    stripePaymentIntentId: `pi_addon_${uniq()}`, status: 'success', paymentMethod: 'stripe',
  });
  const addon = await Booking.create({
    userId: party.player._id, eventId: party.event._id, parentEventId: party.event.eventId, occurrenceStart: party.occ,
    kind: 'addon', parentBookingId: party.booking._id, addedSeats: seats,
    guestInfo: names.map((n) => ({ name: n })), status: 'pending',
    amount, discountAmount: 0, finalAmount, paymentId: payment.paymentId, paymentIntentId: payment.stripePaymentIntentId,
  });
  return { addon, payment };
}

const joinOf = (party) => EventJoin.getJoin(party.player._id, party.event._id, party.occ);
/** The join with a guest ledger (a party made before this feature gets one on first touch). */
const ledgerOf = async (party) => EventJoin.ensureGuestLedger(await joinOf(party), party.booking._id);

describe('calculatePrimaryRefund', () => {
  const { calculatePrimaryRefund } = require('../src/utils/refundHelper');
  const pay = { finalAmount: 315, amount: 300, discountAmount: 0, stripePaymentIntentId: 'pi_1' };

  it('keeps the legacy amount and key when no guest was refunded one by one', () => {
    expect(calculatePrimaryRefund(pay)).toMatchObject({ refundAmountInCents: 30000, idempotencyKey: 'refund_pi_1', refundAmountTotal: 300 });
  });

  it('refunds only the rest, under a different key, after partial refunds', () => {
    expect(calculatePrimaryRefund({ ...pay, partialRefunds: [{}], refundAmount: 100 }))
      .toMatchObject({ refundAmountInCents: 20000, idempotencyKey: 'refund_pi_1_rest', refundAmountTotal: 300 });
  });

  it('never refunds more than the booking paid, even with rounding (3 seats of 100.01)', () => {
    const { calculateSeatRefund } = require('../src/utils/refundHelper');
    const p = { finalAmount: 315.03, amount: 300.03, discountAmount: 0 };
    let already = 0;
    let total = 0;
    for (let i = 0; i < 3; i += 1) {
      const r = calculateSeatRefund(p, null, 3, already, 1);
      already += r.refundAmountInCents;
      total += r.refundAmountInCents;
    }
    expect(total).toBeLessThanOrEqual(30003);
  });
});

describe('parseGuests', () => {
  it('requires one named guest per seat and trims input', () => {
    expect(svc.parseGuests({ seats: 2, guestInfo: [{ name: ' A ' }, { name: 'B', phone: ' 050 ' }] }))
      .toEqual({ seats: 2, guests: [{ name: 'A', phone: null }, { name: 'B', phone: '050' }] });
    expect(() => svc.parseGuests({ seats: 2, guestInfo: [{ name: 'A' }] })).toThrow(/Mismatched/);
    expect(() => svc.parseGuests({ guestInfo: [{ name: '  ' }] })).toThrow(/needs a name/);
    expect(() => svc.parseGuests({ seats: 0, guestInfo: [] })).toThrow(/at least one/);
  });
});

describe('confirmAddOn', () => {
  it('adds the seats to the existing join once, keeps a ledger, and is idempotent', async () => {
    const party = await makeParty({ guestsCount: 2 });
    const { addon } = await makeAddon(party, ['New A', 'New B']);

    const first = await svc.confirmAddOn(addon._id);
    expect(first.result).toBe('confirmed');
    expect(first.applied).toBe(true);

    let join = await joinOf(party);
    expect(join.guestsCount).toBe(4);
    expect(join.guests.filter((g) => g.status === 'active')).toHaveLength(3); // 1 original guest + 2 added
    expect(join.guestInfo.map((g) => g.name)).toEqual(['Orig Guest 1', 'New A', 'New B']);
    expect(await EventJoin.getParticipantCount(party.event._id, party.occ)).toBe(4);
    expect((await Booking.findById(addon._id)).status).toBe('booked');

    const again = await svc.confirmAddOn(addon._id);
    expect(again.applied).toBeFalsy();
    join = await joinOf(party);
    expect(join.guestsCount).toBe(4); // not double added
  });

  it('never double-adds or auto-refunds when webhook and verify confirm concurrently at the capacity edge', async () => {
    // capacity 4, the party already holds 2, the add-on takes the last 2
    const party = await makeParty({ guestsCount: 2, maxGuest: 4 });
    const { addon } = await makeAddon(party, ['X', 'Y']);

    const results = await Promise.all(Array.from({ length: 6 }, () => svc.confirmAddOn(addon._id)));

    expect(results.every((r) => r.result !== 'refunded')).toBe(true);
    const join = await joinOf(party);
    expect(join.guestsCount).toBe(4);
    expect(await EventJoin.getParticipantCount(party.event._id, party.occ)).toBe(4);
    expect(refundCalls()).toHaveLength(0);
    expect((await Booking.findById(addon._id)).status).toBe('booked');
  });

  it('refunds a paid add-on automatically when the event filled up meanwhile', async () => {
    const party = await makeParty({ guestsCount: 2, maxGuest: 3 }); // 1 spot left
    const { addon, payment } = await makeAddon(party, ['X', 'Y']); // wants 2

    const out = await svc.confirmAddOn(addon._id);

    expect(out.result).toBe('refunded');
    expect((await joinOf(party)).guestsCount).toBe(2);
    expect((await Booking.findById(addon._id)).status).toBe('failed');
    expect((await Payment.findById(payment.paymentId)).status).toBe('refunded');
    expect(refundCalls()).toHaveLength(1);
    expect(refundCalls()[0][0].payment_intent).toBe(payment.stripePaymentIntentId);
  });
});

describe('removeGuest', () => {
  it('refunds each seat of an add-on separately (own idempotency key) and closes the add-on on its last seat', async () => {
    const party = await makeParty({ guestsCount: 1 });
    const { addon, payment } = await makeAddon(party, ['A', 'B']); // 2 x 100 = 200 + 5% VAT
    await svc.confirmAddOn(addon._id);
    const join = await joinOf(party);
    const [gA, gB] = join.guests;

    const r1 = await svc.removeGuest({ role: 'player', actorId: party.player._id, ownerUserId: party.player._id, eventId: party.event._id, guestId: gA.guestId });
    expect(r1.refund).toMatchObject({ eligible: true, processed: true, amount: 100 });
    expect((await joinOf(party)).guestsCount).toBe(2);
    expect((await Booking.findById(addon._id)).status).toBe('booked');
    expect((await Payment.findById(payment.paymentId)).status).toBe('success'); // still paid for guest B

    const r2 = await svc.removeGuest({ role: 'player', actorId: party.player._id, ownerUserId: party.player._id, eventId: party.event._id, guestId: gB.guestId });
    expect(r2.refund).toMatchObject({ eligible: true, processed: true, amount: 100 }); // the remainder, never more
    expect((await joinOf(party)).guestsCount).toBe(1);
    expect((await Booking.findById(addon._id)).status).toBe('cancelled');
    const pay = await Payment.findById(payment.paymentId);
    expect(pay.status).toBe('refunded');
    expect(pay.refundAmount).toBe(200);
    expect(pay.partialRefunds).toHaveLength(2);

    const keys = stripe().refunds.create.mock.calls.map((c) => c[1].idempotencyKey);
    expect(keys).toEqual([`refund_${payment.stripePaymentIntentId}_${gA.guestId}`, `refund_${payment.stripePaymentIntentId}_${gB.guestId}`]);
    expect(await EventJoin.getParticipantCount(party.event._id, party.occ)).toBe(1);
  });

  it('frees the seat but refunds nothing when a player removes a guest inside 24h', async () => {
    const party = await makeParty({ guestsCount: 2, hoursFromNow: 5 });
    const join = await ledgerOf(party);
    const out = await svc.removeGuest({ role: 'player', actorId: party.player._id, ownerUserId: party.player._id, eventId: party.event._id, guestId: join.guests[0].guestId });

    expect(out.refund.eligible).toBe(false);
    expect(out.refund.processed).toBe(false);
    expect((await joinOf(party)).guestsCount).toBe(1);
    expect(refundCalls()).toHaveLength(0);
  });

  it('refunds when the organiser removes a guest inside 24h', async () => {
    const party = await makeParty({ guestsCount: 2, hoursFromNow: 5 });
    const join = await ledgerOf(party);
    const out = await svc.removeGuest({ role: 'organiser', actorId: party.organiser._id, ownerUserId: party.player._id, eventId: party.event._id, guestId: join.guests[0].guestId });

    expect(out.refund).toMatchObject({ processed: true, amount: 100 });
    expect(refundCalls()).toHaveLength(1);
  });

  it('refunds nothing when an organiser removes a guest after the event started (the seat is still freed)', async () => {
    const party = await makeParty({ guestsCount: 2, hoursFromNow: -0.5 }); // started 30 minutes ago, still running
    const join = await ledgerOf(party);

    const out = await svc.removeGuest({ role: 'organiser', actorId: party.organiser._id, ownerUserId: party.player._id, eventId: party.event._id, guestId: join.guests[0].guestId });

    expect(out.refund).toMatchObject({ eligible: false, processed: false, amount: 0 });
    expect(refundCalls()).toHaveLength(0);
    expect((await joinOf(party)).guestsCount).toBe(1);
  });

  it('removes a guest only once when player and organiser race', async () => {
    const party = await makeParty({ guestsCount: 3 });
    const join = await ledgerOf(party);
    const gid = join.guests[0].guestId;
    const attempt = (role, actor) => svc.removeGuest({ role, actorId: actor, ownerUserId: party.player._id, eventId: party.event._id, guestId: gid })
      .then(() => 'ok', (e) => e.code);

    const results = await Promise.all([attempt('player', party.player._id), attempt('organiser', party.organiser._id), attempt('player', party.player._id)]);

    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'GUEST_ALREADY_REMOVED')).toHaveLength(2);
    expect((await joinOf(party)).guestsCount).toBe(2);
    expect(refundCalls()).toHaveLength(1);
  });

  it('a legacy party (no ledger) gets one on first removal and refunds that guest\'s share of the original payment', async () => {
    const party = await makeParty({ guestsCount: 3 }); // 300 + VAT, 2 guests, join has no ledger yet
    expect((await joinOf(party)).guests).toBeUndefined();
    const ledger = await EventJoin.ensureGuestLedger(await joinOf(party), party.booking._id);
    expect(ledger.guests).toHaveLength(2);

    const out = await svc.removeGuest({ role: 'player', actorId: party.player._id, ownerUserId: party.player._id, eventId: party.event._id, guestId: ledger.guests[1].guestId });
    expect(out.refund.amount).toBe(100); // 300 / 3 seats
    expect((await joinOf(party)).guestsCount).toBe(2);
  });
});

describe('endpoints', () => {
  it('POST add-guests creates a pending add-on + PaymentIntent and leaves the join untouched until paid', async () => {
    const party = await makeParty({ guestsCount: 2 });

    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/add-guests`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({ seats: 2, guestInfo: [{ name: 'New A', phone: '050' }, { name: 'New B' }] });

    expect(res.status).toBe(201);
    expect(res.body.data.paymentRequired).toBe(true);
    expect(res.body.data.paymentIntent.clientSecret).toBeTruthy();
    expect(res.body.data.payment.finalAmount).toBe(210); // 2 x 100 + 5% VAT at the current price
    expect(res.body.data.booking).toMatchObject({ kind: 'addon', seats: 2, status: 'pending' });

    expect((await joinOf(party)).guestsCount).toBe(2);
    const addons = await Booking.findAddonsByParent(party.booking._id);
    expect(addons).toHaveLength(1);
    expect(addons[0]).toMatchObject({ kind: 'addon', addedSeats: 2, status: 'pending', guestsCount: 0 });

    // payment lands: the same confirm the webhook / verifyPayment run
    const out = await svc.confirmAddOn(addons[0]._id);
    expect(out.result).toBe('confirmed');
    expect((await joinOf(party)).guestsCount).toBe(4);
  });

  it('rejects guests that exceed the spots left', async () => {
    const party = await makeParty({ guestsCount: 2, maxGuest: 3 });
    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/add-guests`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({ seats: 2, guestInfo: [{ name: 'A' }, { name: 'B' }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NOT_ENOUGH_SPOTS');
  });

  it('refuses guests when the organiser does not allow them', async () => {
    const party = await makeParty({ guestsCount: 1 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventOurGuestAllowed: false } });
    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/add-guests`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({ seats: 1, guestInfo: [{ name: 'A' }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('GUESTS_NOT_ALLOWED');
  });

  it('refuses another player\'s booking', async () => {
    const party = await makeParty({ guestsCount: 1 });
    const other = await createPlayer();
    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/add-guests`)
      .set('Authorization', `Bearer ${tokenFor(other)}`)
      .send({ seats: 1, guestInfo: [{ name: 'A' }] });
    expect(res.status).toBe(403);
  });

  it('cancelling the original booking cancels the whole party and refunds every payment', async () => {
    const party = await makeParty({ guestsCount: 2 });
    const { addon, payment: addonPayment } = await makeAddon(party, ['A', 'B']);
    await svc.confirmAddOn(addon._id);
    // one guest of the ORIGINAL booking was already refunded one by one
    const join = await ledgerOf(party);
    const origGuest = join.guests.find((g) => String(g.bookingId) === String(party.booking._id));
    await svc.removeGuest({ role: 'player', actorId: party.player._id, ownerUserId: party.player._id, eventId: party.event._id, guestId: origGuest.guestId });
    stripe().refunds.create.mockClear();

    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/cancel`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.addOns.cancelled).toBe(1);
    expect(await joinOf(party)).toBeNull(); // everyone left, every seat freed
    expect(await EventJoin.getParticipantCount(party.event._id, party.occ)).toBe(0);
    expect((await Booking.findById(addon._id)).status).toBe('cancelled');
    expect((await Booking.findById(party.booking._id)).status).toBe('cancelled');

    // add-on: remaining 200 (under its own key). primary: 200 - 100 already refunded = 100 (key must differ from the first refund's)
    const calls = refundCalls().map((c) => ({ pi: c[0].payment_intent, cents: c[0].amount, key: c[1].idempotencyKey }));
    expect(calls).toContainEqual({ pi: addonPayment.stripePaymentIntentId, cents: 20000, key: `refund_${addonPayment.stripePaymentIntentId}_rest` });
    expect(calls).toHaveLength(1);
    // The primary refund runs inside cancelBooking (its own Stripe client), so check it through the payment record:
    // 100 refunded for the removed guest + 100 remaining = 200 (5% VAT kept), nothing refunded twice.
    const primaryPay = await Payment.findById(party.payment.paymentId);
    expect(primaryPay.status).toBe('refunded');
    expect(primaryPay.refundAmount).toBe(200);
    expect((await Payment.findById(addonPayment.paymentId)).refundAmount).toBe(200);
  });

  it('refunds guests bought at a different price and tells the player the combined total', async () => {
    // original booking: 1 seat at AED 2 (e.g. "Early Bird"); added guest: 1 seat at AED 3 (e.g. "Basic")
    const party = await makeParty({ price: 2, guestsCount: 1 });
    const { addon, payment: addonPayment } = await makeAddon(party, ['Tier Guest'], { price: 3 });
    await svc.confirmAddOn(addon._id);
    stripe().refunds.create.mockClear();

    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/cancel`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.refund.totalRefunded).toBe(5);
    expect(res.body.data.addOns.refundedTotal).toBe(3);
    expect((await Payment.findById(party.payment.paymentId)).refundAmount).toBe(2);
    expect((await Payment.findById(addonPayment.paymentId)).refundAmount).toBe(3);
    expect(refundCalls().map((c) => c[0].amount)).toContain(300);

    // one refund notice with the whole amount (it used to say only AED 2, the original booking's part)
    const notes = await getDB().collection('notifications').find({ recipientId: party.player._id, type: 'refund_initiated' }).toArray();
    expect(notes).toHaveLength(1);
    expect(notes[0].message).toContain('AED 5 ');
    expect(notes[0].message).toContain('AED 2 for your booking + AED 3 for your added guests');
    expect(notes[0].message).toContain('AED 0.25');
  });

  it('cancelling an add-on removes only its guests', async () => {
    const party = await makeParty({ guestsCount: 2 });
    const { addon } = await makeAddon(party, ['A', 'B']);
    await svc.confirmAddOn(addon._id);

    const res = await request(app)
      .post(`/api/bookings/${addon.bookingId}/cancel`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.removedGuests).toHaveLength(2);
    expect((await joinOf(party)).guestsCount).toBe(2); // the player and the original guest stay
    expect((await Booking.findById(party.booking._id)).status).toBe('booked');
    expect((await Booking.findById(addon._id)).status).toBe('cancelled');
  });

  it('lets a participant list expose guest ids and the combined paid amount to the organiser', async () => {
    const party = await makeParty({ guestsCount: 2 });
    const { addon } = await makeAddon(party, ['A']);
    await svc.confirmAddOn(addon._id);
    await Booking.updateStatus(party.booking.bookingId, 'booked'); // keep primary booked

    const list = await EventJoin.getEventParticipants(party.event._id, party.occ);
    const me = list.find((p) => p.userId === party.player.userId);
    expect(me.guestsCount).toBe(3);
    expect(me.guests.map((g) => g.name)).toEqual(['Orig Guest 1', 'A']);
    expect(me.paidAmount).toBe(210 + 105);
  });
});

describe('organiser approval (private / approval-required events)', () => {
  it('needs approval, pays once, and only for exactly the approved guests', async () => {
    const party = await makeParty({ guestsCount: 1 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventApprovalRequired: true } });
    const guests = [{ name: 'Approved A' }, { name: 'Approved B' }];
    const pay = (body) => request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests`).set('Authorization', `Bearer ${party.token}`).send(body);

    // 1) no approval yet
    let res = await pay({ seats: 2, guestInfo: guests });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('APPROVAL_REQUIRED');

    // 2) player requests
    res = await request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests/request`).set('Authorization', `Bearer ${party.token}`).send({ seats: 2, guestInfo: guests });
    expect(res.status).toBe(201);
    const requestId = res.body.data.request.requestId;
    expect(res.body.data.request.status).toBe('pending');

    // a second request while one is open is refused
    res = await request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests/request`).set('Authorization', `Bearer ${party.token}`).send({ seats: 1, guestInfo: [{ name: 'Z' }] });
    expect(res.status).toBe(409);

    // still pending: cannot pay
    res = await pay({ seats: 2, guestInfo: guests });
    expect(res.status).toBe(403);

    // 3) organiser sees and approves it
    res = await request(app).get(`/api/events/${party.event._id}/guest-requests`).set('Authorization', `Bearer ${party.orgToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.requests[0]).toMatchObject({ requestId, type: 'add_guests', seats: 2 });
    res = await request(app).post(`/api/events/${party.event._id}/guest-requests/${requestId}/accept`).set('Authorization', `Bearer ${party.orgToken}`).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.request.status).toBe('accepted');

    // 4) different guests than approved
    res = await pay({ seats: 2, guestInfo: [{ name: 'Someone Else' }, { name: 'Approved B' }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('APPROVAL_MISMATCH');

    // 5) the approved guests can be paid for; a re-tap supersedes the first checkout and reuses the approval
    res = await pay({ seats: 2, guestInfo: guests });
    expect(res.status).toBe(201);
    res = await pay({ seats: 2, guestInfo: guests });
    expect(res.status).toBe(201);
    const pending = await Booking.findAddonsByParent(party.booking._id, ['pending']);
    expect(pending).toHaveLength(1);

    // 6) paid: the approval is consumed
    await svc.confirmAddOn(pending[0]._id);
    expect((await GuestAddRequest.findById(requestId)).status).toBe('paid');
    expect((await joinOf(party)).guestsCount).toBe(3);
    res = await pay({ seats: 2, guestInfo: guests });
    expect(res.status).toBe(403);
  });

  it('a request is rejected as unavailable when the seats are gone by approval time', async () => {
    const party = await makeParty({ guestsCount: 1, maxGuest: 3 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventApprovalRequired: true } });
    const guests = [{ name: 'A' }, { name: 'B' }];
    let res = await request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests/request`).set('Authorization', `Bearer ${party.token}`).send({ seats: 2, guestInfo: guests });
    const requestId = res.body.data.request.requestId;

    // someone else takes a seat meanwhile
    const other = await createPlayer();
    await EventJoin.join(other._id, party.event._id, party.occ, { guestsCount: 1, capacityLimit: 3 });

    res = await request(app).post(`/api/events/${party.event._id}/guest-requests/${requestId}/accept`).set('Authorization', `Bearer ${party.orgToken}`).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EVENT_FULL');
    expect((await GuestAddRequest.findById(requestId)).status).toBe('rejected');
  });

  it('only the event\'s organiser can decide', async () => {
    const party = await makeParty({ guestsCount: 1 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventApprovalRequired: true } });
    const r = await request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests/request`).set('Authorization', `Bearer ${party.token}`).send({ seats: 1, guestInfo: [{ name: 'A' }] });
    const stranger = await createOrganiser('Other Organiser');
    const res = await request(app).post(`/api/events/${party.event._id}/guest-requests/${r.body.data.request.requestId}/accept`).set('Authorization', `Bearer ${tokenFor(stranger)}`).send({});
    expect(res.status).toBe(403);
  });
});

describe('promo codes on add-ons', () => {
  it('count toward the per-user limit: a 1-use code used on the booking cannot be reused on an add-on', async () => {
    const party = await makeParty({ guestsCount: 1 });
    const code = await createCode({ userUsageLimit: 1, discountValue: 10, ownerId: party.organiser._id });
    const pay = (body) => request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests`).set('Authorization', `Bearer ${party.token}`).send(body);

    // first add-on uses the code
    let res = await pay({ seats: 1, guestInfo: [{ name: 'A' }], promoCodes: [code.code] });
    expect(res.status).toBe(201);
    expect(res.body.data.payment.discountAmount).toBe(10);
    const first = (await Booking.findAddonsByParent(party.booking._id, ['pending']))[0];
    await Payment.claimSuccess(first.paymentId);
    await promoRedemption.confirm({ bookingId: first._id });
    await svc.confirmAddOn(first._id);

    // second add-on with the same code is refused
    res = await pay({ seats: 1, guestInfo: [{ name: 'B' }], promoCodes: [code.code] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('USER_LIMIT_REACHED');

    // without the code it is fine, at the current full price
    res = await pay({ seats: 1, guestInfo: [{ name: 'B' }] });
    expect(res.status).toBe(201);
    expect(res.body.data.payment.finalAmount).toBe(105);
  });
});


describe('webhook (the path the original bug lived in)', () => {
  const sendWebhook = (piId) =>
    request(app)
      .post('/api/payments/webhook')
      .set('stripe-signature', 't=1,v1=x')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: piId, payment_method: 'pm_test' } } }));

  it('adds the seats and books the add-on when payment succeeds, once, even if Stripe retries', async () => {
    const party = await makeParty({ guestsCount: 2 });
    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/add-guests`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({ seats: 2, guestInfo: [{ name: 'New A' }, { name: 'New B' }] });
    expect(res.status).toBe(201);
    const piId = res.body.data.paymentIntent.id;
    expect((await joinOf(party)).guestsCount).toBe(2);

    expect((await sendWebhook(piId)).status).toBe(200);

    const join = await joinOf(party);
    expect(join.guestsCount).toBe(4);
    expect(join.guestInfo.map((g) => g.name)).toEqual(['Orig Guest 1', 'New A', 'New B']);
    const [addon] = await Booking.findAddonsByParent(party.booking._id);
    expect(addon.status).toBe('booked');
    expect((await Payment.findByStripePaymentIntentId(piId)).status).toBe('success');

    expect((await sendWebhook(piId)).status).toBe(200); // Stripe retry
    expect((await joinOf(party)).guestsCount).toBe(4);
    expect(await EventJoin.getParticipantCount(party.event._id, party.occ)).toBe(4);
  });
});

describe('safety rules found in review', () => {
  it('organiser removal after the event started refunds no add-on (the primary payment is not refunded either)', async () => {
    const party = await makeParty({ guestsCount: 1 });
    const { addon } = await makeAddon(party, ['A']);
    await svc.confirmAddOn(addon._id);
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await getDB().collection('bookings').updateOne({ _id: party.booking._id }, { $set: { occurrenceStart: past } });
    const primary = await Booking.findById(party.booking._id);
    stripe().refunds.create.mockClear();

    const out = await svc.cancelAddOns({ primary, event: party.event, mode: 'organiser' });

    expect(out.refundedTotal).toBe(0);
    expect(refundCalls()).toHaveLength(0);
    expect((await Booking.findById(addon._id)).status).toBe('cancelled');
  });

  it('an expired request never blocks a new one', async () => {
    const party = await makeParty({ guestsCount: 1 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventApprovalRequired: true } });
    const ask = () => request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests/request`).set('Authorization', `Bearer ${party.token}`).send({ seats: 1, guestInfo: [{ name: 'A' }] });

    const first = await ask();
    expect(first.status).toBe(201);
    expect((await ask()).status).toBe(409);

    await getDB().collection('guestAddRequests').updateOne({ _id: new (require('mongodb').ObjectId)(first.body.data.request.requestId) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const organiserList = await request(app).get(`/api/events/${party.event._id}/guest-requests`).set('Authorization', `Bearer ${party.orgToken}`);
    expect(organiserList.body.data.requests).toHaveLength(0); // expired: not shown to the organiser

    const second = await ask();
    expect(second.status).toBe(201);
    expect((await GuestAddRequest.findById(first.body.data.request.requestId)).status).toBe('expired');
  });

  it('the database allows only one open request per player and occurrence (concurrent requests)', async () => {
    const party = await makeParty({ guestsCount: 1 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventApprovalRequired: true } });
    const ask = () => request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests/request`).set('Authorization', `Bearer ${party.token}`).send({ seats: 1, guestInfo: [{ name: 'A' }] });
    const results = await Promise.all([ask(), ask(), ask(), ask()]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
  });

  it('a free event adds the approved guests as soon as the organiser approves', async () => {
    const party = await makeParty({ guestsCount: 1, price: 0 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventApprovalRequired: true } });
    const ask = await request(app).post(`/api/bookings/${party.booking.bookingId}/add-guests/request`).set('Authorization', `Bearer ${party.token}`).send({ seats: 2, guestInfo: [{ name: 'A' }, { name: 'B' }] });
    const requestId = ask.body.data.request.requestId;

    const res = await request(app).post(`/api/events/${party.event._id}/guest-requests/${requestId}/accept`).set('Authorization', `Bearer ${party.orgToken}`).send({});

    expect(res.status).toBe(200);
    expect(res.body.data.guestsAdded).toBe(true);
    expect((await joinOf(party)).guestsCount).toBe(3);
    expect((await GuestAddRequest.findById(requestId)).status).toBe('paid');
    const [addon] = await Booking.findAddonsByParent(party.booking._id);
    expect(addon).toMatchObject({ status: 'booked', addedSeats: 2, finalAmount: 0 });
  });

  it('organiser guest tools need occurrenceStart on recurring events', async () => {
    const party = await makeParty({ guestsCount: 2 });
    await getDB().collection('events').updateOne({ _id: party.event._id }, { $set: { eventFrequency: ['weekly'] } });
    const join = await EventJoin.ensureGuestLedger(await joinOf(party), party.booking._id);
    const url = `/api/events/${party.event._id}/participants/${party.player._id}/guests/${join.guests[0].guestId}`;

    let res = await request(app).delete(url).set('Authorization', `Bearer ${party.orgToken}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OCCURRENCE_REQUIRED');

    res = await request(app).delete(`${url}?occurrenceStart=${encodeURIComponent(party.occ)}`).set('Authorization', `Bearer ${party.orgToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.refund.processed).toBe(true);
  });

  it('guest ids and phone numbers are only shown to the organiser', async () => {
    const party = await makeParty({ guestsCount: 2 });
    await EventJoin.ensureGuestLedger(await joinOf(party), party.booking._id);

    const asPublic = await request(app).get(`/api/events/${party.event._id}/participants`);
    expect(asPublic.status).toBe(200);
    expect(asPublic.body.data.participants[0].guests).toBeUndefined();

    const asOrganiser = await request(app).get(`/api/events/${party.event._id}/participants`).set('Authorization', `Bearer ${party.orgToken}`);
    expect(asOrganiser.body.data.participants[0].guests).toHaveLength(1);
  });
});


describe('verifyPayment tells the truth about add-ons', () => {
  const verify = (party, piId) =>
    request(app).post('/api/payments/verify').set('Authorization', `Bearer ${party.token}`).send({ payment_intent_id: piId });

  it('says the guests were added only when the add-on is booked', async () => {
    const party = await makeParty({ guestsCount: 1 });
    const { addon, payment } = await makeAddon(party, ['A']);
    await svc.confirmAddOn(addon._id);

    const res = await verify(party, payment.stripePaymentIntentId);

    expect(res.status).toBe(200);
    expect(res.body.data.addOn.result).toBe('confirmed');
    expect(res.body.data.booking.status).toBe('booked');
  });

  it('does not say guests were added when the webhook already refunded them (event filled up)', async () => {
    const party = await makeParty({ guestsCount: 2, maxGuest: 3 }); // 1 spot left, the add-on wants 2
    const { addon, payment } = await makeAddon(party, ['A', 'B']);
    const out = await svc.confirmAddOn(addon._id); // what the webhook does: auto-refund
    expect(out.result).toBe('refunded');
    // even if a payment row reads 'success' while its add-on was refunded, the add-on booking is what counts
    await getDB().collection('payments').updateOne({ paymentId: payment.paymentId }, { $set: { status: 'success' } });

    const res = await verify(party, payment.stripePaymentIntentId);

    expect(res.status).toBe(200);
    expect(res.body.message).not.toMatch(/guests added successfully/i);
    expect(res.body.data.addOn.result).toBe('refunded');
    expect(res.body.data.booking.status).toBe('failed');
    expect((await joinOf(party)).guestsCount).toBe(2);
  });
});


describe('refunded payments are never claimed again', () => {
  it('claimSuccess refuses a refunded payment and leaves it refunded', async () => {
    const party = await makeParty({ guestsCount: 1 });
    const { payment } = await makeAddon(party, ['A']);
    await Payment.markRefunded(payment.paymentId, { refundId: 're_1', refundAmount: 100 });

    expect(await Payment.claimSuccess(payment.paymentId, payment.stripePaymentIntentId, 'pm_x')).toBeNull();
    expect((await Payment.findById(payment.paymentId)).status).toBe('refunded');
  });

  it('a Stripe webhook retry after an automatic refund does not flip the payment back to success', async () => {
    const party = await makeParty({ guestsCount: 2, maxGuest: 4 });
    const res = await request(app)
      .post(`/api/bookings/${party.booking.bookingId}/add-guests`)
      .set('Authorization', `Bearer ${party.token}`)
      .send({ seats: 2, guestInfo: [{ name: 'A' }, { name: 'B' }] });
    expect(res.status).toBe(201);
    const piId = res.body.data.paymentIntent.id;
    const hook = () =>
      request(app)
        .post('/api/payments/webhook')
        .set('stripe-signature', 't=1,v1=x')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: piId, payment_method: 'pm_test' } } }));

    // someone else takes the seats between checkout and payment
    const other = await createPlayer();
    await EventJoin.join(other._id, party.event._id, party.occ, { guestsCount: 2, capacityLimit: 4 });

    expect((await hook()).status).toBe(200); // paid, event full: refunded automatically
    const afterFirst = await Payment.findByStripePaymentIntentId(piId);
    expect(afterFirst.status).toBe('refunded');
    stripe().refunds.create.mockClear();

    expect((await hook()).status).toBe(200); // retry
    const afterRetry = await Payment.findByStripePaymentIntentId(piId);
    expect(afterRetry.status).toBe('refunded');
    expect(afterRetry.refundId).toBe(afterFirst.refundId);
    expect(refundCalls()).toHaveLength(0);
    expect((await joinOf(party)).guestsCount).toBe(2);
  });
});
