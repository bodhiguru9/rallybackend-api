/**
 * The organiser's "Recent transactions" must show what the player paid for the event (price after the promo,
 * before VAT). Books with a code through the real checkout paths, then reads what /analytics and /transactions return.
 */
const request = require('supertest');
const express = require('express');
const { protect } = require('../../src/middleware/auth');
const bookEvent = require('../../src/controllers/booking/bookEvent.controller');
const { stripeWebhook } = require('../../src/controllers/payment/webhook.controller');
const organiserRoutes = require('../../src/routes/organiser.routes');
const { createOrganiser, createPlayer, createPaidEvent, createCode, createLegacyCode, tokenFor, col } = require('./helpers');

const app = express();
app.post('/webhook', express.raw({ type: 'application/json' }), stripeWebhook);
app.use(express.json());
app.post('/api/bookings/book-event/:eventId', protect, bookEvent);
app.use('/api/organizers', organiserRoutes);

const book = (player, event, codes) =>
  request(app)
    .post(`/api/bookings/book-event/${event._id.toString()}`)
    .set('Authorization', `Bearer ${tokenFor(player)}`)
    .send(codes ? { promoCodes: codes } : {});

const pay = (pi) =>
  request(app)
    .post('/webhook')
    .set('stripe-signature', 'test')
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: pi, payment_method: 'pm_test' } } }));

const asOrganiser = (organiser, path) =>
  request(app).get(`/api/organizers${path}`).set('Authorization', `Bearer ${tokenFor(organiser)}`);

// What the app shows for a row (organiser-service mapTransaction): original price minus the discount
const shownPrice = (t) => Number(t.amount) - Number(t.discountAmount || 0);

describe('organiser recent transactions with a promo code', () => {
  let organiser;
  let event;

  beforeAll(async () => {
    organiser = await createOrganiser('Transactions Organiser');
    event = await createPaidEvent(organiser, { price: 100 });
  });

  it('a paid booking with a 20% code is listed at 80 (not 100) by /analytics and /transactions', async () => {
    const player = await createPlayer();
    const promo = await createCode({ ownerId: organiser._id, discountValue: 20 });
    const res = await book(player, event, [promo.code]);
    expect([200, 201]).toContain(res.status);
    await pay(res.body.data.paymentIntent.id);

    const stored = await col('payments').findOne({ stripePaymentIntentId: res.body.data.paymentIntent.id });
    expect(stored).toMatchObject({ amount: 100, discountAmount: 20, finalAmount: 85 });

    const analytics = await asOrganiser(organiser, '/analytics');
    expect(analytics.status).toBe(200);
    const fromAnalytics = analytics.body.data.transactions.find((t) => t.paymentId === stored.paymentId);
    expect(fromAnalytics).toBeDefined();
    expect(shownPrice(fromAnalytics)).toBe(80);

    const list = await asOrganiser(organiser, '/transactions');
    expect(list.status).toBe(200);
    const fromList = (list.body.data.transactions || list.body.data).find((t) => t.paymentId === stored.paymentId);
    expect(fromList).toBeDefined();
    expect(shownPrice(fromList)).toBe(80);
  });

  it('a booking retried with a different code set is priced and listed with the new code only', async () => {
    const player = await createPlayer();
    const promo = await createCode({ ownerId: organiser._id, discountValue: 10 });
    const first = await book(player, event, null); // full price, left unpaid
    expect([200, 201]).toContain(first.status);
    const second = await book(player, event, [promo.code]); // same event, now with the code
    expect([200, 201]).toContain(second.status);
    expect(second.body.data.payment.discountAmount).toBe(10);
    await pay(second.body.data.paymentIntent.id);

    const stored = await col('payments').findOne({ stripePaymentIntentId: second.body.data.paymentIntent.id });
    expect(stored).toMatchObject({ amount: 100, discountAmount: 10 });
    const analytics = await asOrganiser(organiser, '/analytics');
    const row = analytics.body.data.transactions.find((t) => t.paymentId === stored.paymentId);
    expect(shownPrice(row)).toBe(90);
  });
  it('a 100% promo booking is listed at 0, and adds nothing to the revenue totals', async () => {
    const freeOrganiser = await createOrganiser('Free Booking Organiser');
    const freeEvent = await createPaidEvent(freeOrganiser, { price: 2 });
    const player = await createPlayer();
    const promo = await createLegacyCode({ ownerId: freeOrganiser._id, discountValue: 100 });
    const res = await book(player, freeEvent, [promo.code]);
    expect([200, 201]).toContain(res.status);

    const payment = await col('payments').findOne({ eventId: { $in: [freeEvent._id, freeEvent._id.toString()] } });
    expect(payment).toMatchObject({ amount: 2, discountAmount: 2, finalAmount: 0 });

    const analytics = await asOrganiser(freeOrganiser, '/analytics');
    expect(analytics.status).toBe(200);
    const row = analytics.body.data.transactions.find((t) => t.paymentId === payment.paymentId);
    expect(row).toBeDefined();
    expect(shownPrice(row)).toBe(0);
    expect(analytics.body.data.revenue.total).toBe(0);
    expect(analytics.body.data.bookings.totalRevenue).toBe(0);
    expect(analytics.body.data.stats.totalRevenue).toBe(0);

    const list = await asOrganiser(freeOrganiser, '/transactions');
    const fromList = (list.body.data.transactions || list.body.data).find((t) => t.paymentId === payment.paymentId);
    expect(shownPrice(fromList)).toBe(0);
  });
});
