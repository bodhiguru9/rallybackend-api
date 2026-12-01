/**
 * GET /api/promo-codes/:id/players/:userId (the organiser's "Player details" screen).
 * Owner-only, confirmed redemptions only, name and photo only (no phone or email).
 */
const request = require('supertest');
const express = require('express');
const { protect } = require('../../src/middleware/auth');
const bookEvent = require('../../src/controllers/booking/bookEvent.controller');
const { stripeWebhook } = require('../../src/controllers/payment/webhook.controller');
const promoRoutes = require('../../src/routes/promo.routes');
const { ObjectId } = require('mongodb');
const { createOrganiser, createPlayer, createPaidEvent, createCode, tokenFor, col } = require('./helpers');

const app = express();
app.post('/webhook', express.raw({ type: 'application/json' }), stripeWebhook);
app.use(express.json());
app.post('/api/bookings/book-event/:eventId', protect, bookEvent);
app.use('/api/promo-codes', promoRoutes);

const book = (player, event, codes) =>
  request(app)
    .post(`/api/bookings/book-event/${event._id.toString()}`)
    .set('Authorization', `Bearer ${tokenFor(player)}`)
    .send({ promoCodes: codes });

const pay = (pi) =>
  request(app)
    .post('/webhook')
    .set('stripe-signature', 'test')
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: pi, payment_method: 'pm_test' } } }));

const details = (organiser, promo, player) =>
  request(app)
    .get(`/api/promo-codes/${promo._id.toString()}/players/${player._id.toString()}`)
    .set('Authorization', `Bearer ${tokenFor(organiser)}`);

describe('promo code player details', () => {
  let organiser;
  let otherOrganiser;
  let event;
  let promo;
  let secondPromo;
  let player;

  beforeAll(async () => {
    organiser = await createOrganiser('Details Organiser');
    otherOrganiser = await createOrganiser('Other Details Organiser');
    event = await createPaidEvent(organiser, { price: 100 });
    promo = await createCode({ ownerId: organiser._id, discountValue: 20, userUsageLimit: 5 });
    secondPromo = await createCode({ ownerId: organiser._id, discountValue: 10 });
    player = await createPlayer('Maria Adam');
    const res = await book(player, event, [promo.code]);
    await pay(res.body.data.paymentIntent.id);
  });

  it('returns the player, the code stats and one card per confirmed use', async () => {
    const res = await details(organiser, promo, player);
    expect(res.status).toBe(200);
    const { player: p, code, events, alsoUsed } = res.body.data;
    expect(p).toMatchObject({ name: 'Maria Adam', bookedEvents: 1, totalSpent: 80 });
    expect(code).toMatchObject({ code: promo.code, saved: 20, uses: 1, userUsageLimit: 5 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      title: event.eventName,
      originalAmount: 100,
      discountAmount: 20,
      paidAmount: 80,
      status: 'upcoming',
    });
    expect(events[0].attendees.count).toBe(1);
    expect(alsoUsed).toBeNull();
  });

  it('exposes no phone, email or gender', async () => {
    const res = await details(organiser, promo, player);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/mobileNumber|"phone"|"email"|"gender"|@test\.com|\+97150/);
  });

  it('lists another code of the same organiser the player used as "also used"', async () => {
    const otherEvent = await createPaidEvent(organiser, { price: 50 });
    const res = await book(player, otherEvent, [secondPromo.code]);
    await pay(res.body.data.paymentIntent.id);

    const out = await details(organiser, promo, player);
    expect(out.body.data.alsoUsed).toMatchObject({ code: secondPromo.code, eventName: otherEvent.eventName });
    // and "booked" now counts both events with this organiser
    expect(out.body.data.player.bookedEvents).toBe(2);
  });

  it('is a 404 for an organiser who does not own the code', async () => {
    const res = await details(otherOrganiser, promo, player);
    expect(res.status).toBe(404);
  });

  it('is a 404 for a player who has not used the code', async () => {
    const stranger = await createPlayer('Stranger');
    const res = await details(organiser, promo, stranger);
    expect(res.status).toBe(404);
  });

  it('does not count a reservation that was never confirmed', async () => {
    const reservedOnly = await createPlayer('Unpaid');
    await book(reservedOnly, event, [promo.code]); // reserved, never paid
    const res = await details(organiser, promo, reservedOnly);
    expect(res.status).toBe(404);
  });

  it('rejects a player (non-organiser) caller', async () => {
    const res = await request(app)
      .get(`/api/promo-codes/${promo._id.toString()}/players/${player._id.toString()}`)
      .set('Authorization', `Bearer ${tokenFor(player)}`);
    expect([401, 403]).toContain(res.status);
  });
  it('a confirmed package use (no event) does not 500: it counts in uses and saved but gets no event card', async () => {
    const packagePlayer = await createPlayer('Package Player');
    const packagePromo = await createCode({ ownerId: organiser._id, discountValue: 10 });
    await col('promoRedemptions').insertOne({
      redemptionId: 'PRDPKG' + Date.now(),
      promoCodeId: packagePromo._id,
      codeSnapshot: packagePromo.code,
      fundedBy: 'organiser',
      discountType: 'percentage',
      discountValue: 10,
      userId: packagePlayer._id,
      organiserId: organiser._id,
      targetType: 'package',
      eventId: null,
      parentEventId: null,
      packageId: new ObjectId(),
      bookingId: null,
      packagePurchaseId: new ObjectId(),
      paymentId: null,
      originalAmount: 200,
      discountAmount: 20,
      paidAmount: 180,
      vatAmount: 9,
      rallyDueAmount: 0,
      status: 'confirmed',
      reservedAt: new Date(),
      confirmedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await details(organiser, packagePromo, packagePlayer);
    expect(res.status).toBe(200);
    expect(res.body.data.code).toMatchObject({ uses: 1, saved: 20 });
    expect(res.body.data.events).toEqual([]);
  });

  it('counts events whose creatorId is stored as a string (legacy data)', async () => {
    const legacyOrganiser = await createOrganiser('Legacy Organiser');
    const legacyEvent = await createPaidEvent(legacyOrganiser, { price: 100 });
    await col('events').updateOne({ _id: legacyEvent._id }, { $set: { creatorId: legacyOrganiser._id.toString() } });
    const legacyPromo = await createCode({ ownerId: legacyOrganiser._id, discountValue: 20 });
    const legacyPlayer = await createPlayer('Legacy Player');
    const booked = await book(legacyPlayer, legacyEvent, [legacyPromo.code]);
    await pay(booked.body.data.paymentIntent.id);

    const res = await details(legacyOrganiser, legacyPromo, legacyPlayer);
    expect(res.status).toBe(200);
    expect(res.body.data.player).toMatchObject({ bookedEvents: 1, totalSpent: 80 });
  });
});
