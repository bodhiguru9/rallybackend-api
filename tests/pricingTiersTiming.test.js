/**
 * How much do price tiers add to GET /api/events/:id? (multiple-price-tiers-plan.md, section 2)
 *
 * Two events with the same 50 attendees: a normal single-price event (unchanged code, the baseline) and a tiered
 * one. Each is requested 30 times in a row and the times are printed (average, median, p95). The database is the
 * shared test database, so the absolute numbers include the network; what matters is the difference.
 */
const request = require('supertest');
const express = require('express');
const { ObjectId } = require('mongodb');
const { getDB } = require('../src/config/database');
const Event = require('../src/models/Event');
const EventJoin = require('../src/models/EventJoin');
const eventTiersService = require('../src/services/eventTiers.service');
const { createOrganiser, createPlayer, tokenFor } = require('./promo/helpers');

const app = express();
app.use(express.json());
app.use('/api/events', require('../src/routes/event.routes'));

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ATTENDEES = 50;
const CALLS = 30;

/** 50 real-looking players (inserted directly: hashing 50 passwords would only slow the test down). */
async function seedPlayers(n) {
  const db = getDB();
  const base = 800000 + Math.floor(Math.random() * 100000);
  const docs = Array.from({ length: n }, (_, i) => ({
    _id: new ObjectId(),
    userId: base + i,
    userType: 'player',
    email: `timing_${uniq()}_${i}@test.com`,
    mobileNumber: `+97155${Math.floor(1000000 + Math.random() * 9000000)}`,
    fullName: `Timing Player ${i}`,
    isEmailVerified: true,
    createdAt: new Date(),
  }));
  await db.collection('users').insertMany(docs);
  return docs;
}

async function seedJoins(event, players, withTiers) {
  const occ = new Date(event.eventDateTime).toISOString();
  const tierIds = withTiers ? event.pricingTiers.map((t) => t.tierId) : [];
  const joins = players.map((p, i) => ({
    userId: p._id,
    eventId: event._id,
    occurrenceStart: occ,
    guestsCount: 1,
    guestInfo: [],
    ...(withTiers ? { primaryTierId: tierIds[i % 2], tierSeats: { [tierIds[i % 2]]: 1 } } : {}),
    joinedAt: new Date(),
  }));
  await getDB().collection('eventJoins').insertMany(joins);
  await EventJoin.rebuildOccupancy(event._id, occ);
}

async function time(path, headers = {}) {
  const samples = [];
  for (let i = 0; i < CALLS; i += 1) {
    const start = process.hrtime.bigint();
    const res = await request(app).get(path).set(headers);
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    expect(res.status).toBe(200);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const avg = samples.reduce((s, x) => s + x, 0) / samples.length;
  return { avg, median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.floor(sorted.length * 0.95) - 1] };
}

const fmt = (r) => `avg ${r.avg.toFixed(0)} ms, median ${r.median.toFixed(0)} ms, p95 ${r.p95.toFixed(0)} ms`;

it(`event page time: tiered vs single price, ${ATTENDEES} attendees, ${CALLS} calls each`, async () => {
  const organiser = await createOrganiser();
  const viewer = await createPlayer();
  const players = await seedPlayers(ATTENDEES);
  const eventDateTime = new Date(Date.now() + 72 * 3600 * 1000).toISOString();

  const single = await Event.create({
    creatorId: organiser._id, eventName: `Timing single ${uniq()}`, eventType: 'public', eventSports: ['padel'],
    eventDateTime, eventMaxGuest: 100, eventPricePerGuest: 60, eventCreatorName: organiser.fullName,
  });
  const tierFields = eventTiersService.prepareTiersForCreate(
    [
      { name: 'Learner', price: 100, spots: 60, maxPerPerson: 2 },
      { name: 'Trained', price: 200, spots: 40, maxPerPerson: 2 },
    ],
    eventDateTime
  );
  const tieredCreated = await Event.create({
    creatorId: organiser._id, eventName: `Timing tiered ${uniq()}`, eventType: 'public', eventSports: ['padel'],
    eventDateTime, eventCreatorName: organiser.fullName, ...tierFields,
  });
  const tiered = await getDB().collection('events').findOne({ _id: tieredCreated._id });

  await seedJoins(single, players, false);
  await seedJoins(tiered, players, true);

  // warm up (connections, require caches)
  await request(app).get(`/api/events/${single._id}`);
  await request(app).get(`/api/events/${tiered._id}`);

  const auth = { Authorization: `Bearer ${tokenFor(viewer)}` };
  const results = {
    'single price, signed out': await time(`/api/events/${single._id}`),
    'tiered, signed out': await time(`/api/events/${tiered._id}`),
    'single price, signed in': await time(`/api/events/${single._id}`, auth),
    'tiered, signed in': await time(`/api/events/${tiered._id}`, auth),
  };
  // eslint-disable-next-line no-console
  console.log(
    'EVENT PAGE TIMING\n' + Object.entries(results).map(([name, r]) => `  ${name}: ${fmt(r)}`).join('\n')
  );

  // The tiers add at most one small read (the seat counter), done alongside the other reads
  expect(results['tiered, signed out'].avg).toBeLessThan(results['single price, signed out'].avg * 1.5 + 60);
  expect(results['tiered, signed in'].avg).toBeLessThan(results['single price, signed in'].avg * 1.5 + 60);
}, 180000);
