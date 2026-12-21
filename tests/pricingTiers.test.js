/**
 * Price tiers (multiple-price-tiers-plan.md): validation, availability, atomic seat counters, per-person limit,
 * booking / pricing, edit rules and per-tier refunds. Runs against the sandboxed *_test collections with Stripe
 * mocked (tests/setup.js).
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
const Event = require('../src/models/Event');
const Booking = require('../src/models/Booking');
const Payment = require('../src/models/Payment');
const EventJoin = require('../src/models/EventJoin');
const pricingService = require('../src/services/pricing.service');
const addGuestsService = require('../src/services/addGuests.service');
const eventTiersService = require('../src/services/eventTiers.service');
const tiers = require('../src/utils/pricingTiers');
const { createOrganiser, createPlayer, tokenFor } = require('./promo/helpers');

const app = express();
app.use(express.json());
app.use('/api/bookings', require('../src/routes/booking.routes'));
app.use('/api/events', require('../src/routes/event.routes'));
app.use('/api/pricing-tiers', require('../src/routes/pricingTier.routes'));

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const iso = (d) => new Date(d).toISOString();
const stripe = () => addGuestsService.getStripe();

const hoursFromNow = (h) => new Date(Date.now() + h * 60 * 60 * 1000);

const learner = (extra = {}) => ({ name: 'Learner', price: 100, description: 'New to the sport', spots: 3, maxPerPerson: 2, ...extra });
const trained = (extra = {}) => ({ name: 'Trained', price: 200, description: null, spots: 5, maxPerPerson: 3, ...extra });

/** A tiered event as the create endpoint would store it (capacity and price derived, counter seeded). */
async function createTieredEvent(organiser, rawTiers = [learner(), trained()], { hours = 72 } = {}) {
  const eventDateTime = hoursFromNow(hours).toISOString();
  const fields = eventTiersService.prepareTiersForCreate(rawTiers, eventDateTime);
  const created = await Event.create({
    creatorId: organiser._id,
    eventName: `Tier Test Event ${uniq()}`,
    eventType: 'public',
    eventSports: ['padel'],
    eventDateTime,
    eventCreatorName: organiser.fullName,
    eventOurGuestAllowed: true,
    ...fields,
  });
  await eventTiersService.seedOccupancy(created);
  return getDB().collection('events').findOne({ _id: created._id });
}

const tierOf = (event, name) => event.pricingTiers.find((t) => t.name === name);
const joinTier = (event, name) => {
  const t = tierOf(event, name);
  return { tierId: t.tierId, cap: t.spots, maxPerPerson: t.maxPerPerson };
};
const occOf = (event) => iso(event.eventDateTime);
const counter = (event) => EventJoin.getOccupancy(event._id, occOf(event));

/** Join a player to `seats` seats of a tier through the same call the payment confirmation makes. */
const joinPlayer = (player, event, tierName, seats = 1, extra = {}) =>
  EventJoin.join(player._id, event._id, occOf(event), {
    guestsCount: seats,
    capacityLimit: event.eventMaxGuest,
    tier: joinTier(event, tierName),
    ...extra,
  });

// ───────────────────────────────────────────────────────────────────────────
describe('normalizeTiers', () => {
  it('stores clean tiers with generated ids, order and derived event fields', () => {
    const out = tiers.normalizeTiers([learner(), trained()], { eventStart: hoursFromNow(48) });
    expect(out.errors).toEqual([]);
    expect(out.tiers.map((t) => t.name)).toEqual(['Learner', 'Trained']);
    expect(out.tiers[0].tierId).toMatch(/^t_[0-9a-f]{10}$/);
    expect(out.tiers.map((t) => t.order)).toEqual([0, 1]);
    expect(tiers.deriveEventTierFields(out.tiers)).toMatchObject({
      hasTiers: true, eventMaxGuest: 8, eventPricePerGuest: 100, eventPriceMin: 100, eventPriceMax: 200,
    });
  });

  it('rejects free tiers, duplicate names, a limit above the spots, too many tiers and missing names', () => {
    expect(tiers.normalizeTiers([learner({ price: 0 })]).errors[0]).toMatch(/more than 0/);
    expect(tiers.normalizeTiers([learner(), learner({ name: ' learner ' })]).errors.join()).toMatch(/already called/);
    expect(tiers.normalizeTiers([learner({ maxPerPerson: 9 })]).errors[0]).toMatch(/more than the total spots/);
    expect(tiers.normalizeTiers([learner({ name: '' })]).errors[0]).toMatch(/name is required/);
    const six = Array.from({ length: 6 }, (_, i) => learner({ name: `T${i}` }));
    expect(tiers.normalizeTiers(six).errors[0]).toMatch(/at most 5/);
  });

  it('only accepts an early bird end date that is in the future and before the event', () => {
    const early = (endsAt) => tiers.normalizeTiers([learner({ kind: 'early_bird', endsAt })], { eventStart: hoursFromNow(48) });
    expect(early(hoursFromNow(24).toISOString()).errors).toEqual([]);
    expect(early(hoursFromNow(-1).toISOString()).errors[0]).toMatch(/in the future/);
    expect(early(hoursFromNow(60).toISOString()).errors[0]).toMatch(/before the event starts/);
    // a normal tier ignores a stray end date
    expect(tiers.normalizeTiers([learner({ endsAt: hoursFromNow(-5).toISOString() })]).tiers[0].endsAt).toBeNull();
  });

  it('treats an unknown tierId as a new tier, keeps known ones, and reports removed tiers', () => {
    const first = tiers.normalizeTiers([learner(), trained()]).tiers;
    const out = tiers.normalizeTiers(
      [{ ...learner({ price: 120 }), tierId: first[0].tierId }, { ...trained(), tierId: 't_forged00000' }],
      { existingTiers: first }
    );
    expect(out.errors).toEqual([]);
    expect(out.tiers[0].tierId).toBe(first[0].tierId);
    expect(out.tiers[1].tierId).not.toBe('t_forged00000');
    expect(out.removedTierIds).toEqual([first[1].tierId]);
  });

  it('never lets spots drop below what is sold, and closing freezes the spots to the sold count', () => {
    const first = tiers.normalizeTiers([learner()]).tiers;
    const id = first[0].tierId;
    expect(tiers.normalizeTiers([{ ...learner({ spots: 2 }), tierId: id }], { existingTiers: first, soldByTier: { [id]: 3 } }).errors[0])
      .toMatch(/lower than the 3 already booked/);
    const closed = tiers.normalizeTiers([{ ...learner(), tierId: id, status: 'closed' }], { existingTiers: first, soldByTier: { [id]: 2 } });
    expect(closed.errors).toEqual([]);
    expect(closed.tiers[0]).toMatchObject({ status: 'closed', spots: 2 });
  });
});

describe('buildPublicTiers / resolveTierForBooking', () => {
  const event = () => {
    const t = tiers.normalizeTiers([
      learner({ spots: 5 }),
      trained({ kind: 'early_bird', endsAt: hoursFromNow(10).toISOString(), spots: 4 }),
      { name: 'Old', price: 50, spots: 1, maxPerPerson: 1 },
    ], { eventStart: hoursFromNow(48) }).tiers;
    t[2].status = 'closed';
    return { pricingTiers: t, eventMaxGuest: 10 };
  };

  it('shows ready-to-render statuses and hides closed tiers', () => {
    const ev = event();
    const [a, b] = ev.pricingTiers;
    const out = tiers.buildPublicTiers(ev, { reserved: 4, tiers: { [a.tierId]: 3, [b.tierId]: 4 } });
    expect(out.map((t) => t.name)).toEqual(['Learner', 'Trained']);
    expect(out[0]).toMatchObject({ status: 'low', spotsLeft: 2, maxForYou: 2 });
    expect(out[1]).toMatchObject({ status: 'sold_out', maxForYou: 0 });
    expect(tiers.buildPublicTiers(ev, null)[0]).toMatchObject({ status: 'available', spotsLeft: null, maxForYou: 2 });
    // an early bird after its end date
    const later = tiers.buildPublicTiers(ev, null, new Date(Date.now() + 11 * 3600 * 1000));
    expect(later[1].status).toBe('ended');
  });

  it('is limited by the event total even when the tier still has spots, and by what the player already holds', () => {
    const ev = event();
    const [a] = ev.pricingTiers;
    expect(tiers.buildPublicTiers(ev, { reserved: 9, tiers: { [a.tierId]: 0 } })[0]).toMatchObject({ status: 'low', spotsLeft: 1 });
    expect(tiers.buildPublicTiers(ev, null, new Date(), { [a.tierId]: 1 })[0].maxForYou).toBe(1);
  });

  it('fails closed: a tiered event needs a valid tier, and checks window, room and the per-person limit', () => {
    const ev = event();
    const [a, b, closed] = ev.pricingTiers;
    const code = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
    expect(code(() => tiers.resolveTierForBooking(ev, null, 1))).toBe('TIER_REQUIRED');
    expect(code(() => tiers.resolveTierForBooking(ev, 'nope', 1))).toBe('TIER_NOT_FOUND');
    expect(code(() => tiers.resolveTierForBooking(ev, closed.tierId, 1))).toBe('TIER_CLOSED');
    const afterEnd = new Date(Date.now() + 11 * 3600 * 1000);
    expect(code(() => tiers.resolveTierForBooking(ev, b.tierId, 1, { now: afterEnd }))).toBe('TIER_ENDED');
    // confirming a paid booking honours the tier even after its window (the player started paying in time)
    expect(tiers.resolveTierForBooking(ev, b.tierId, 1, { now: afterEnd, checkWindow: false, checkRoom: false }).name).toBe('Trained');
    expect(code(() => tiers.resolveTierForBooking(ev, a.tierId, 1, { occupancy: { reserved: 5, tiers: { [a.tierId]: 5 } } }))).toBe('TIER_SOLD_OUT');
    expect(code(() => tiers.resolveTierForBooking(ev, a.tierId, 2, { occupancy: { reserved: 4, tiers: { [a.tierId]: 4 } } }))).toBe('TIER_NOT_ENOUGH_SPOTS');
    expect(code(() => tiers.resolveTierForBooking(ev, a.tierId, 2, { held: 1 }))).toBe('TIER_LIMIT_PER_PERSON');
    expect(tiers.resolveTierForBooking({ eventMaxGuest: 5 }, null, 1)).toBeNull(); // no tiers: unchanged behaviour
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('seat counters (atomic, per tier and per event)', () => {
  it('sells exactly the tier cap under a race, and leaves the other tier alone', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser); // Learner 3, Trained 5, capacity 8
    expect(event.eventMaxGuest).toBe(8);
    expect(event.eventPricePerGuest).toBe(100);

    const players = await Promise.all(Array.from({ length: 6 }, () => createPlayer()));
    const results = await Promise.allSettled(players.map((p) => joinPlayer(p, event, 'Learner')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    results.filter((r) => r.status === 'rejected').forEach((r) => expect(r.reason.code).toBe('EVENT_FULL'));

    const c = await counter(event);
    expect(c.tiers[tierOf(event, 'Learner').tierId]).toBe(3);
    expect(c.reserved).toBe(3);

    // Trained is untouched and still sells its own 5
    const more = await Promise.all(Array.from({ length: 5 }, () => createPlayer()));
    await Promise.all(more.map((p) => joinPlayer(p, event, 'Trained')));
    expect((await counter(event)).reserved).toBe(8);
    const late = await createPlayer();
    await expect(joinPlayer(late, event, 'Trained')).rejects.toMatchObject({ code: 'EVENT_FULL' });
  }, 60000);

  it('a complimentary seat (no tier) only uses the event total, which no tier can exceed', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser, [learner({ spots: 2, maxPerPerson: 2 })]);
    const [invited, p1, p2] = await Promise.all([createPlayer(), createPlayer(), createPlayer()]);
    await EventJoin.join(invited._id, event._id, occOf(event), { capacityLimit: event.eventMaxGuest }); // invite: no tier
    await joinPlayer(p1, event, 'Learner');
    await expect(joinPlayer(p2, event, 'Learner')).rejects.toMatchObject({ code: 'EVENT_FULL' }); // total (2) is used up
    const c = await counter(event);
    expect(c.reserved).toBe(2);
    expect(c.tiers[tierOf(event, 'Learner').tierId]).toBe(1);
  });

  it('leaving releases the seats of the right tier and of the event', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser);
    const player = await createPlayer();
    await joinPlayer(player, event, 'Learner', 2);
    const id = tierOf(event, 'Learner').tierId;
    expect((await counter(event)).tiers[id]).toBe(2);
    await EventJoin.leave(player._id, event._id, occOf(event));
    const c = await counter(event);
    expect(c.tiers[id]).toBe(0);
    expect(c.reserved).toBe(0);
  });

  it('rebuilds a missing counter from the joins (tier counts included)', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser);
    const p = await createPlayer();
    await joinPlayer(p, event, 'Trained', 2);
    await getDB().collection('eventOccupancy').deleteOne({ _id: EventJoin._occupancyKey(event._id, occOf(event)) });
    await EventJoin.rebuildOccupancy(event._id, occOf(event));
    const c = await counter(event);
    expect(c.reserved).toBe(2);
    expect(c.tiers[tierOf(event, 'Trained').tierId]).toBe(2);
  });
});

describe('guests added later: per-person limit, tier of every seat, per-tier refunds', () => {
  /** A booked player with a primary booking + payment in `tierName` (price per seat before VAT). */
  async function bookedParty(event, tierName, seats = 1) {
    const player = await createPlayer();
    const t = tierOf(event, tierName);
    const amount = t.price * seats;
    const finalAmount = Math.round(amount * 1.05 * 100) / 100;
    const payment = await Payment.create({
      userId: player._id, eventId: event._id.toString(), parentEventId: event.eventId, occurrenceStart: occOf(event),
      amount, discountAmount: 0, finalAmount, vatAmount: finalAmount - amount,
      stripePaymentIntentId: `pi_${uniq()}`, status: 'success', paymentMethod: 'stripe', ...tiers.tierSnapshot(t),
    });
    const booking = await Booking.create({
      userId: player._id, eventId: event._id, parentEventId: event.eventId, occurrenceStart: occOf(event),
      status: 'booked', amount, discountAmount: 0, finalAmount, guestsCount: seats,
      guestInfo: Array.from({ length: seats - 1 }, (_, i) => ({ name: `Orig ${i + 1}` })),
      paymentId: payment.paymentId, paymentIntentId: payment.stripePaymentIntentId, bookedAt: new Date(), ...tiers.tierSnapshot(t),
    });
    await joinPlayer(player, event, tierName, seats, { guestInfo: booking.guestInfo });
    return { player, booking, payment };
  }

  /** A paid add-on booking in `tierName`, applied to the join like the payment confirmation does. */
  async function paidAddon(event, party, tierName, names) {
    const t = tierOf(event, tierName);
    const amount = t.price * names.length;
    const finalAmount = Math.round(amount * 1.05 * 100) / 100;
    const payment = await Payment.create({
      userId: party.player._id, kind: 'addon', eventId: event._id.toString(), parentEventId: event.eventId, occurrenceStart: occOf(event),
      amount, discountAmount: 0, finalAmount, vatAmount: finalAmount - amount,
      stripePaymentIntentId: `pi_addon_${uniq()}`, status: 'success', paymentMethod: 'stripe', ...tiers.tierSnapshot(t),
    });
    const addon = await Booking.create({
      userId: party.player._id, eventId: event._id, parentEventId: event.eventId, occurrenceStart: occOf(event),
      kind: 'addon', parentBookingId: party.booking._id, addedSeats: names.length,
      guestInfo: names.map((n) => ({ name: n })), status: 'pending',
      amount, discountAmount: 0, finalAmount, paymentId: payment.paymentId, paymentIntentId: payment.stripePaymentIntentId,
      ...tiers.tierSnapshot(t),
    });
    return addGuestsService.confirmAddOn(addon._id);
  }

  it('adds guests in another tier, counts them there, and keeps the player within the per-person limit', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser); // Learner max 2 / person, Trained max 3 / person
    const party = await bookedParty(event, 'Learner', 1);
    const learnerId = tierOf(event, 'Learner').tierId;
    const trainedId = tierOf(event, 'Trained').tierId;

    expect((await paidAddon(event, party, 'Trained', ['T1', 'T2'])).result).toBe('confirmed');
    let join = await EventJoin.getJoin(party.player._id, event._id, occOf(event));
    expect(join.tierSeats).toEqual({ [learnerId]: 1, [trainedId]: 2 });
    expect(join.guestsCount).toBe(3);

    expect((await paidAddon(event, party, 'Learner', ['L1'])).result).toBe('confirmed'); // 2nd Learner seat: at the limit
    // a 3rd Learner seat goes over the limit of 2: the payment is refunded automatically, nothing is added
    stripe().refunds.create.mockClear();
    const over = await paidAddon(event, party, 'Learner', ['L2']);
    expect(over.result).toBe('refunded');
    expect(stripe().refunds.create).toHaveBeenCalledTimes(1);
    join = await EventJoin.getJoin(party.player._id, event._id, occOf(event));
    expect(join.tierSeats[learnerId]).toBe(2);
    const c = await counter(event);
    expect(c.tiers[learnerId]).toBe(2);
    expect(c.tiers[trainedId]).toBe(2);
    expect(c.reserved).toBe(4);
  }, 60000);

  it('lists the tiers a guest can be added in, with this player\'s own limit, in the party overview', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser);
    const party = await bookedParty(event, 'Learner', 2); // already holds 2 of Learner (its limit)
    const overview = await addGuestsService.buildPartyOverview(party.booking, event);
    const byName = Object.fromEntries(overview.tiers.map((t) => [t.name, t]));
    expect(byName.Learner).toMatchObject({ maxForYou: 0, price: 100 });
    expect(byName.Trained).toMatchObject({ maxForYou: 3, price: 200, status: 'available' });
    // a normal event has no tiers in its overview
    const plain = await Event.create({
      creatorId: organiser._id, eventName: `Plain ${uniq()}`, eventType: 'public', eventSports: ['padel'],
      eventDateTime: hoursFromNow(72).toISOString(), eventMaxGuest: 10, eventPricePerGuest: 60, eventCreatorName: organiser.fullName,
    });
    const plainBooking = await Booking.create({
      userId: party.player._id, eventId: plain._id, occurrenceStart: occOf(plain), status: 'booked',
      amount: 60, finalAmount: 63, guestsCount: 1,
    });
    expect((await addGuestsService.buildPartyOverview(plainBooking, plain)).tiers).toBeUndefined();
  }, 60000);

  it('the organiser\'s participant list says which tier each seat is in', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser);
    const party = await bookedParty(event, 'Learner', 2);
    await paidAddon(event, party, 'Trained', ['T1']);
    const result = await EventJoin.getEventParticipants(event._id, occOf(event));
    const participants = Array.isArray(result) ? result : result.participants;
    const mine = participants.find((p) => String(p.userId) === String(party.player.userId));
    expect(mine.tierSeats).toEqual({ [tierOf(event, 'Learner').tierId]: 2, [tierOf(event, 'Trained').tierId]: 1 });
  }, 60000);

  it('removing a guest frees that seat in its own tier and refunds the price of the tier it paid for', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser);
    const party = await bookedParty(event, 'Learner', 2); // player + 1 guest at Learner AED 100
    await paidAddon(event, party, 'Trained', ['Trained Guest']); // + 1 guest at Trained AED 200
    const learnerId = tierOf(event, 'Learner').tierId;
    const trainedId = tierOf(event, 'Trained').tierId;

    let join = await EventJoin.getJoin(party.player._id, event._id, occOf(event));
    const trainedGuest = join.guests.find((g) => g.tierId === trainedId);
    const learnerGuest = join.guests.find((g) => g.tierId === learnerId);
    expect(trainedGuest).toBeTruthy();
    expect(learnerGuest).toBeTruthy();

    stripe().refunds.create.mockClear();
    const r1 = await addGuestsService.removeGuest({
      role: 'organiser', actorId: organiser._id, ownerUserId: party.player._id, eventId: event._id, guestId: trainedGuest.guestId,
    });
    expect(r1.refund.amount).toBe(200); // the Trained price, VAT kept
    expect(stripe().refunds.create.mock.calls[0][0].amount).toBe(20000);

    const r2 = await addGuestsService.removeGuest({
      role: 'organiser', actorId: organiser._id, ownerUserId: party.player._id, eventId: event._id, guestId: learnerGuest.guestId,
    });
    expect(r2.refund.amount).toBe(100); // the Learner price
    expect(stripe().refunds.create.mock.calls[1][0].amount).toBe(10000);

    join = await EventJoin.getJoin(party.player._id, event._id, occOf(event));
    expect(join.tierSeats).toEqual({ [learnerId]: 1, [trainedId]: 0 });
    const c = await counter(event);
    expect(c.tiers[learnerId]).toBe(1);
    expect(c.tiers[trainedId]).toBe(0);
    expect(c.reserved).toBe(1);
  }, 60000);
});

// ───────────────────────────────────────────────────────────────────────────
describe('pricing and booking', () => {
  it('quotes the tier price, and refuses a tiered event without a tier (fail closed)', async () => {
    const organiser = await createOrganiser();
    const player = await createPlayer();
    const event = await createTieredEvent(organiser);
    const a = tierOf(event, 'Learner');
    const b = tierOf(event, 'Trained');

    const quote = await pricingService.quote({ targetType: 'event', eventId: event._id, guestsCount: 2, tierId: b.tierId, userId: player._id, codes: [] });
    expect(quote).toMatchObject({ originalAmount: 400, vatAmount: 20, finalAmount: 420 });
    const one = await pricingService.quote({ targetType: 'event', eventId: event._id, guestsCount: 1, tierId: a.tierId, userId: player._id, codes: [] });
    expect(one.originalAmount).toBe(100);

    await expect(pricingService.quote({ targetType: 'event', eventId: event._id, guestsCount: 1, userId: player._id, codes: [] }))
      .rejects.toMatchObject({ code: 'TIER_REQUIRED' });
    await expect(pricingService.quote({ targetType: 'event', eventId: event._id, guestsCount: 4, tierId: b.tierId, userId: player._id, codes: [] }))
      .rejects.toMatchObject({ code: 'TIER_LIMIT_PER_PERSON' }); // Trained allows 3 per person
  });

  it('books through the API: tier required, tier price charged, tier stored on the booking and payment', async () => {
    const organiser = await createOrganiser();
    const player = await createPlayer();
    const event = await createTieredEvent(organiser);
    const b = tierOf(event, 'Trained');
    const token = tokenFor(player);

    const missing = await request(app).post(`/api/bookings/book-event/${event._id}`).set('Authorization', `Bearer ${token}`).send({ guestsCount: 1 });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('TIER_REQUIRED');

    const res = await request(app).post(`/api/bookings/book-event/${event._id}`).set('Authorization', `Bearer ${token}`)
      .send({ guestsCount: 2, tierId: b.tierId, guestInfo: [{ name: 'Friend' }] });
    expect(res.status).toBe(201);
    const booking = await getDB().collection('bookings').findOne({ userId: player._id, eventId: event._id });
    expect(booking).toMatchObject({ tierId: b.tierId, tierName: 'Trained', unitPrice: 200, amount: 400, finalAmount: 420, status: 'pending' });
    const payment = await getDB().collection('payments').findOne({ bookingId: booking.bookingId });
    expect(payment).toMatchObject({ tierId: b.tierId, unitPrice: 200, amount: 400 });

    // the same checkout again is reused; a different tier is a different checkout with its own price
    const other = await request(app).post(`/api/bookings/book-event/${event._id}`).set('Authorization', `Bearer ${token}`)
      .send({ guestsCount: 2, tierId: tierOf(event, 'Learner').tierId, guestInfo: [{ name: 'Friend' }] });
    expect(other.status).toBe(201);
    const bookings = await getDB().collection('bookings').find({ userId: player._id, eventId: event._id }).toArray();
    expect(bookings.map((x) => x.unitPrice).sort()).toEqual([100, 200]);
  }, 60000);

  it('does not let a tiered event be joined directly without paying', async () => {
    const organiser = await createOrganiser();
    const player = await createPlayer();
    const event = await createTieredEvent(organiser);
    const res = await request(app).post(`/api/events/${event._id}/join`).set('Authorization', `Bearer ${tokenFor(player)}`).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TIER_REQUIRED');
  });
});

describe('the event page payload', () => {
  it('returns ready-to-render tiers with the player allowance, and the organiser view with sold counts', async () => {
    const organiser = await createOrganiser();
    const player = await createPlayer();
    const event = await createTieredEvent(organiser);
    await joinPlayer(player, event, 'Learner', 1);
    const others = await Promise.all([createPlayer(), createPlayer()]);
    await Promise.all(others.map((p) => joinPlayer(p, event, 'Learner')));

    const asPlayer = await request(app).get(`/api/events/${event._id}`).set('Authorization', `Bearer ${tokenFor(player)}`);
    expect(asPlayer.status).toBe(200);
    const ev = asPlayer.body.data.event;
    expect(ev).toMatchObject({ hasTiers: true, eventPricePerGuest: 100, eventPriceMin: 100, eventPriceMax: 200, eventMaxGuest: 8 });
    const [l, t] = ev.tiers;
    expect(l).toMatchObject({ name: 'Learner', price: 100, status: 'sold_out', maxForYou: 0 });
    expect(t).toMatchObject({ name: 'Trained', price: 200, status: 'available', maxForYou: 3 });
    expect(ev.pricingTiers).toBeUndefined(); // only the organiser gets the stored tiers

    const asOrganiser = await request(app).get(`/api/events/${event._id}`).set('Authorization', `Bearer ${tokenFor(organiser)}`);
    const stored = asOrganiser.body.data.event.pricingTiers;
    expect(stored.find((x) => x.name === 'Learner').sold).toBe(3);
  }, 60000);

  it('is full when no tier can be bought: an ended early bird with seats left over does not keep it open', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser, [
      { name: 'Early Bird', kind: 'early_bird', price: 80, spots: 5, maxPerPerson: 2, endsAt: hoursFromNow(10).toISOString() },
      learner({ spots: 2, maxPerPerson: 2 }),
    ]);
    // the early bird ends with all its 5 seats unsold
    await getDB().collection('events').updateOne({ _id: event._id }, { $set: { 'pricingTiers.0.endsAt': new Date(Date.now() - 3600 * 1000) } });
    const [a, b, waiting] = await Promise.all([createPlayer(), createPlayer(), createPlayer()]);
    await joinPlayer(a, event, 'Learner');
    await joinPlayer(b, event, 'Learner'); // Learner is now sold out

    const res = await request(app).get(`/api/events/${event._id}`).set('Authorization', `Bearer ${tokenFor(waiting)}`);
    const ev = res.body.data.event;
    expect(ev.tiers.map((t) => t.status)).toEqual(['ended', 'sold_out']);
    expect(ev.isFull).toBe(true);
    expect(ev.spotsInfo).toMatchObject({ spotsFull: true, spotsLeft: 0 });
    expect(ev.availableSpots).toBe(0);

    // so the player can join the waitlist (5 seats are unsold, but none can be bought)
    const wl = await request(app).post(`/api/events/${event._id}/join-waitlist`).set('Authorization', `Bearer ${tokenFor(waiting)}`).send({});
    expect(wl.status).toBeLessThan(300);
    expect(wl.body.success).toBe(true);
  }, 60000);

  it('is not full while a tier can still be bought, and counts only the seats that can be bought', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser, [
      { name: 'Early Bird', kind: 'early_bird', price: 80, spots: 5, maxPerPerson: 2, endsAt: hoursFromNow(10).toISOString() },
      learner({ spots: 2, maxPerPerson: 2 }),
    ]);
    await getDB().collection('events').updateOne({ _id: event._id }, { $set: { 'pricingTiers.0.endsAt': new Date(Date.now() - 3600 * 1000) } });
    const viewer = await createPlayer();
    const res = await request(app).get(`/api/events/${event._id}`).set('Authorization', `Bearer ${tokenFor(viewer)}`);
    expect(res.body.data.event.isFull).toBe(false);
    expect(res.body.data.event.availableSpots).toBe(2); // only Learner's 2 can be bought, not the ended early bird's 5
  });

  it('lists show the price range, and a normal event is unchanged', async () => {
    const organiser = await createOrganiser();
    const tieredEvent = await createTieredEvent(organiser);
    const res = await request(app).get(`/api/events/${tieredEvent._id}`);
    expect(res.body.data.event).toMatchObject({ eventPriceMin: 100, eventPriceMax: 200 });

    const plain = await Event.create({
      creatorId: organiser._id, eventName: `Plain ${uniq()}`, eventType: 'public', eventSports: ['padel'],
      eventDateTime: hoursFromNow(72).toISOString(), eventMaxGuest: 10, eventPricePerGuest: 60, eventCreatorName: organiser.fullName,
    });
    const plainRes = await request(app).get(`/api/events/${plain._id}`);
    expect(plainRes.body.data.event).toMatchObject({ hasTiers: false, eventPriceMin: 60, eventPriceMax: 60 });
    expect(plainRes.body.data.event.tiers).toBeUndefined();
  });
});

describe('editing a tiered event', () => {
  it('turns tiers on only while there are no bookings, and never drops a tier that has bookings', async () => {
    const organiser = await createOrganiser();

    // a normal event with no bookings can get tiers; capacity and price then come from the tiers
    const plain = await Event.create({
      creatorId: organiser._id, eventName: `Plain ${uniq()}`, eventType: 'public', eventSports: ['padel'],
      eventDateTime: hoursFromNow(72).toISOString(), eventMaxGuest: 10, eventPricePerGuest: 60, eventCreatorName: organiser.fullName,
    });
    const update = { eventMaxGuest: 99, eventPricePerGuest: 1 };
    await eventTiersService.applyTiersToUpdate(plain, update, JSON.stringify([learner(), trained()]));
    expect(update).toMatchObject({ eventMaxGuest: 8, eventPricePerGuest: 100, hasTiers: true });
    expect(update.pricingTiers).toHaveLength(2);

    // once someone has booked, a normal event can no longer get tiers
    const booked = await Event.create({
      creatorId: organiser._id, eventName: `Booked ${uniq()}`, eventType: 'public', eventSports: ['padel'],
      eventDateTime: hoursFromNow(72).toISOString(), eventMaxGuest: 10, eventPricePerGuest: 60, eventCreatorName: organiser.fullName,
    });
    await EventJoin.join((await createPlayer())._id, booked._id, iso(booked.eventDateTime), { capacityLimit: 10 });
    await expect(eventTiersService.applyTiersToUpdate(booked, {}, [learner()])).rejects.toMatchObject({ code: 'TIERS_LOCKED' });

    // a tiered event with bookings: capacity/price from the request are ignored, tiers can't be removed or deleted
    const event = await createTieredEvent(organiser);
    const player = await createPlayer();
    await joinPlayer(player, event, 'Learner', 2);
    const noTiersTouched = { eventMaxGuest: 99, eventPricePerGuest: 1, eventName: 'Renamed' };
    await eventTiersService.applyTiersToUpdate(event, noTiersTouched, undefined);
    expect(noTiersTouched).toEqual({ eventName: 'Renamed' });

    await expect(eventTiersService.applyTiersToUpdate(event, {}, [])).rejects.toMatchObject({ code: 'TIERS_LOCKED' });

    const stored = event.pricingTiers;
    const keepTrainedOnly = [{ ...trained(), tierId: stored[1].tierId }];
    await expect(eventTiersService.applyTiersToUpdate(event, {}, keepTrainedOnly)).rejects.toMatchObject({ code: 'TIER_HAS_BOOKINGS' });

    // raising spots is fine; going below what is sold is not; closing freezes the spots to the sold count
    const raise = {};
    await eventTiersService.applyTiersToUpdate(event, raise, [{ ...learner({ spots: 6 }), tierId: stored[0].tierId }, { ...trained(), tierId: stored[1].tierId }]);
    expect(raise.eventMaxGuest).toBe(11);
    await expect(eventTiersService.applyTiersToUpdate(event, {}, [{ ...learner({ spots: 1 }), tierId: stored[0].tierId }, { ...trained(), tierId: stored[1].tierId }]))
      .rejects.toMatchObject({ code: 'INVALID_TIERS' });
    const close = {};
    await eventTiersService.applyTiersToUpdate(event, close, [{ ...learner(), tierId: stored[0].tierId, status: 'closed' }, { ...trained(), tierId: stored[1].tierId }]);
    expect(close.pricingTiers[0]).toMatchObject({ status: 'closed', spots: 2 });
    expect(close.eventMaxGuest).toBe(7); // 2 sold + 5 Trained
    expect(close.eventPriceMin).toBe(200); // the closed tier no longer sets the lowest price
  }, 60000);
});

describe('editing prices through the update endpoint', () => {
  it('closes a price that has bookings, refuses to drop it, and updates the capacity', async () => {
    const organiser = await createOrganiser();
    const event = await createTieredEvent(organiser);
    const player = await createPlayer();
    await joinPlayer(player, event, 'Learner', 1);
    const [l, t] = event.pricingTiers;
    const token = tokenFor(organiser);

    const closed = await request(app).put(`/api/events/${event._id}`).set('Authorization', `Bearer ${token}`)
      .send({ pricingTiers: [{ ...l, status: 'closed' }, t] });
    expect(closed.status).toBe(200);
    const stored = await getDB().collection('events').findOne({ _id: event._id });
    expect(stored.pricingTiers[0]).toMatchObject({ name: 'Learner', status: 'closed', spots: 1 });
    expect(stored.eventMaxGuest).toBe(6); // 1 sold + 5 Trained
    expect(stored.eventPriceMin).toBe(200);

    const dropped = await request(app).put(`/api/events/${event._id}`).set('Authorization', `Bearer ${token}`)
      .send({ pricingTiers: [t] });
    expect(dropped.status).toBe(400);
    expect(dropped.body.code).toBe('TIER_HAS_BOOKINGS');

    // the player's page no longer lists the closed price
    const page = await request(app).get(`/api/events/${event._id}`);
    expect(page.body.data.event.tiers.map((x) => x.name)).toEqual(['Trained']);
  }, 60000);
});

describe('saved tiers (reusable per organiser)', () => {
  it('remembers tiers used on an event, de-duplicated, and lists only the caller\'s', async () => {
    const organiser = await createOrganiser();
    const other = await createOrganiser();
    const built = tiers.normalizeTiers([learner(), trained()]).tiers;
    await eventTiersService.rememberTiers(organiser._id, built);
    await eventTiersService.rememberTiers(organiser._id, built); // same tiers again: no duplicates
    await eventTiersService.rememberTiers(other._id, built.slice(0, 1));

    const mine = await request(app).get('/api/pricing-tiers').set('Authorization', `Bearer ${tokenFor(organiser)}`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.tiers.map((t) => t.name).sort()).toEqual(['Learner', 'Trained']);
    expect(mine.body.data.tiers[0]).toEqual(expect.objectContaining({ price: expect.any(Number) }));

    const id = mine.body.data.tiers[0].id;
    const forbidden = await request(app).delete(`/api/pricing-tiers/${id}`).set('Authorization', `Bearer ${tokenFor(other)}`);
    expect(forbidden.status).toBe(404); // not theirs
    const del = await request(app).delete(`/api/pricing-tiers/${id}`).set('Authorization', `Bearer ${tokenFor(organiser)}`);
    expect(del.status).toBe(200);
    const after = await request(app).get('/api/pricing-tiers').set('Authorization', `Bearer ${tokenFor(organiser)}`);
    expect(after.body.data.tiers).toHaveLength(1);

    const asPlayer = await request(app).get('/api/pricing-tiers').set('Authorization', `Bearer ${tokenFor(await createPlayer())}`);
    expect(asPlayer.status).toBeGreaterThanOrEqual(400); // organisers only
  });
});
