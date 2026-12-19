/**
 * Per-event sponsors and WhatsApp groups: create (multipart, as the app sends it), update, and what the
 * public event details response exposes. Runs against the sandboxed *_test collections.
 */
jest.mock('../src/middleware/s3Upload', () => {
  const multer = require('multer');
  // Parse multipart for real (in memory, no S3) so the tests see what the controllers see.
  const parse = (req, res, next) => multer().any()(req, res, (err) => {
    req.files = undefined;
    next(err);
  });
  return new Proxy({}, {
    get: (target, prop) => {
      if (prop === 'createS3Upload') {
        return () => ({ single: () => parse, array: () => parse, fields: () => parse });
      }
      return parse;
    },
  });
});

const request = require('supertest');
const express = require('express');
const { getDB } = require('../src/config/database');
const { createOrganiser, createPlayer, tokenFor } = require('./promo/helpers');

const app = express();
app.use(express.json());
app.use('/api/users', require('../src/routes/user.routes'));
app.use('/api/events', require('../src/routes/event.routes'));

const as = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });
const INVITE = 'https://chat.whatsapp.com/SecretInvite1';

let org, other, player, sponsorIds, groupIds, foreignSponsorId;

const start = () => new Date(Date.now() + 72 * 3600 * 1000);

async function create(fields = {}) {
  let req = request(app).post('/api/events').set(as(org));
  const base = {
    eventName: 'Sponsored Social',
    eventType: 'social',
    eventSports: 'padel',
    eventDateTime: start().toISOString(),
    eventLocation: 'Al Quoz Academy, Dubai',
    eventDescription: 'A test event',
    eventMaxGuest: '10',
    eventPricePerGuest: '0',
    ...fields,
  };
  Object.entries(base).forEach(([key, value]) => {
    req = req.field(key, value);
  });
  return req;
}

const stored = (eventId) => getDB().collection('events').findOne({ eventId });
const update = (eventId, body) => request(app).put(`/api/events/${eventId}`).set(as(org)).send(body);

beforeAll(async () => {
  org = await createOrganiser('Selections Org');
  other = await createOrganiser('Selections Other');
  player = await createPlayer();

  const sponsors = [
    { title: 'Get 15% off', instagram: '@fastnup', description: 'Electrolytes', link: 'https://fastandup.ae/offer' },
    { title: 'Free grip', instagram: '@gripco' },
    { title: 'Private code SECRET50' },
  ];
  for (const sponsor of sponsors) {
    const res = await request(app).post(`/api/users/${org.userId}/sponsors`).set(as(org)).send(sponsor);
    sponsorIds = res.body.data.sponsors.map((s) => s.id);
  }
  for (const name of ['Tuesday', 'Wednesday', 'Thursday']) {
    const res = await request(app).post(`/api/users/${org.userId}/whatsapp-groups`).set(as(org)).send({ name, link: INVITE });
    groupIds = res.body.data.whatsappGroups.map((g) => g.id);
  }
  const foreign = await request(app).post(`/api/users/${other.userId}/sponsors`).set(as(other)).send({ title: 'Not yours' });
  foreignSponsorId = foreign.body.data.sponsors[0].id;
});

describe('sponsor link', () => {
  const path = () => `/api/users/${other.userId}/sponsors/${foreignSponsorId}`;

  test('can be set and cleared', async () => {
    const set = await request(app).patch(path()).set(as(other)).send({ link: 'https://example.com/deal' });
    expect(set.status).toBe(200);
    expect(set.body.data.sponsors[0].link).toBe('https://example.com/deal');

    const cleared = await request(app).patch(path()).set(as(other)).send({ link: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.sponsors[0].link).toBeNull();
  });

  test.each(['http://example.com', 'javascript:alert(1)', 'not a link', 'https://user:pw@example.com', 42])(
    'rejects %p', async (link) => {
      const res = await request(app).patch(path()).set(as(other)).send({ link });
      expect(res.status).toBe(400);
    },
  );
});

describe('creating an event', () => {
  test('stores the ticked sponsors and groups', async () => {
    const res = await create({
      sponsorIds: JSON.stringify([sponsorIds[0], sponsorIds[1]]),
      whatsappGroupIds: JSON.stringify([groupIds[2]]),
    });
    expect(res.status).toBe(201);
    expect(res.body.data.event.sponsorIds).toEqual([sponsorIds[0], sponsorIds[1]]);
    expect(res.body.data.event.whatsappGroupIds).toEqual([groupIds[2]]);
    const doc = await stored(res.body.data.event.eventId);
    expect(doc.sponsorIds).toEqual([sponsorIds[0], sponsorIds[1]]);
    expect(doc.whatsappGroupIds).toEqual([groupIds[2]]);
  });

  test('"[]" for groups means show none', async () => {
    const res = await create({ whatsappGroupIds: '[]' });
    expect(res.status).toBe(201);
    expect((await stored(res.body.data.event.eventId)).whatsappGroupIds).toEqual([]);
  });

  test('no field (older app) means show all groups and no sponsors', async () => {
    const res = await create();
    expect(res.status).toBe(201);
    const doc = await stored(res.body.data.event.eventId);
    expect(doc.whatsappGroupIds).toBeNull();
    expect(doc.sponsorIds).toEqual([]);
  });

  test('drops ids that belong to someone else or no longer exist', async () => {
    const res = await create({ sponsorIds: JSON.stringify([foreignSponsorId, 'deleted-id', sponsorIds[0]]) });
    expect(res.status).toBe(201);
    expect((await stored(res.body.data.event.eventId)).sponsorIds).toEqual([sponsorIds[0]]);
  });

  test('rejects more than 2', async () => {
    const sponsors = await create({ sponsorIds: JSON.stringify(sponsorIds) });
    expect(sponsors.status).toBe(400);
    const groups = await create({ whatsappGroupIds: JSON.stringify(groupIds) });
    expect(groups.status).toBe(400);
  });

  test('rejects a malformed list', async () => {
    const res = await create({ sponsorIds: '[not json' });
    expect(res.status).toBe(400);
  });

  test('every occurrence of a recurring event gets the selection', async () => {
    let req = request(app).post('/api/events').set(as(org));
    const fields = {
      eventName: 'Weekly Sponsored',
      eventType: 'social',
      eventSports: 'padel',
      eventDateTime: start().toISOString(),
      eventLocation: 'Al Quoz Academy, Dubai',
      eventDescription: 'A recurring test event',
      eventMaxGuest: '10',
      eventPricePerGuest: '0',
      recurrenceWeeks: '2',
      sponsorIds: JSON.stringify([sponsorIds[1]]),
      whatsappGroupIds: JSON.stringify([groupIds[0]]),
    };
    Object.entries(fields).forEach(([key, value]) => {
      req = req.field(key, value);
    });
    req = req.field('eventFrequency[]', 'daily');
    const res = await req;
    expect(res.status).toBe(201);
    expect(res.body.data.events.length).toBeGreaterThan(1);
    for (const event of res.body.data.events) {
      const doc = await stored(event.eventId);
      expect(doc.sponsorIds).toEqual([sponsorIds[1]]);
      expect(doc.whatsappGroupIds).toEqual([groupIds[0]]);
    }
  });
});

describe('editing an event', () => {
  let eventId;
  beforeEach(async () => {
    const res = await create({
      sponsorIds: JSON.stringify([sponsorIds[0]]),
      whatsappGroupIds: JSON.stringify([groupIds[0], groupIds[1]]),
    });
    eventId = res.body.data.event.eventId;
  });

  test('leaves the selection alone when the fields are not sent', async () => {
    const res = await update(eventId, { eventName: 'Renamed' });
    expect(res.status).toBe(200);
    const doc = await stored(eventId);
    expect(doc.sponsorIds).toEqual([sponsorIds[0]]);
    expect(doc.whatsappGroupIds).toEqual([groupIds[0], groupIds[1]]);
  });

  test('changes and clears it (JSON body)', async () => {
    expect((await update(eventId, { sponsorIds: JSON.stringify([sponsorIds[1]]) })).status).toBe(200);
    expect((await stored(eventId)).sponsorIds).toEqual([sponsorIds[1]]);

    expect((await update(eventId, { sponsorIds: '[]', whatsappGroupIds: [] })).status).toBe(200);
    const doc = await stored(eventId);
    expect(doc.sponsorIds).toEqual([]);
    expect(doc.whatsappGroupIds).toEqual([]);
  });

  test('clears it in a multipart body (edit that also changes the photo)', async () => {
    const res = await request(app).put(`/api/events/${eventId}`).set(as(org))
      .field('sponsorIds', '[]').field('whatsappGroupIds', '[]');
    expect(res.status).toBe(200);
    const doc = await stored(eventId);
    expect(doc.sponsorIds).toEqual([]);
    expect(doc.whatsappGroupIds).toEqual([]);
  });

  test('an old event keeps "show all" after an unrelated edit', async () => {
    const created = await create();
    const oldId = created.body.data.event.eventId;
    await getDB().collection('events').updateOne({ eventId: oldId }, { $unset: { whatsappGroupIds: '', sponsorIds: '' } });
    expect((await update(oldId, { eventName: 'Still old' })).status).toBe(200);
    expect((await stored(oldId)).whatsappGroupIds).toBeUndefined();
    const details = await request(app).get(`/api/events/${oldId}`);
    expect(details.body.data.event.whatsappGroupIds).toBeNull();
    expect(details.body.data.event.sponsors).toEqual([]);
  });

  test('rejects more than 2', async () => {
    expect((await update(eventId, { sponsorIds: sponsorIds })).status).toBe(400);
  });
});

describe('event details', () => {
  test('a logged-out visitor sees only the ticked sponsors, in order, and no invite links', async () => {
    const created = await create({
      sponsorIds: JSON.stringify([sponsorIds[1], sponsorIds[0]]),
      whatsappGroupIds: JSON.stringify([groupIds[0]]),
    });
    const res = await request(app).get(`/api/events/${created.body.data.event.eventId}`);
    expect(res.status).toBe(200);
    const { event } = res.body.data;
    expect(event.sponsors).toEqual([
      { id: sponsorIds[1], title: 'Free grip', instagram: 'gripco', description: null, image: null, link: null },
      { id: sponsorIds[0], title: 'Get 15% off', instagram: 'fastnup', description: 'Electrolytes', image: null, link: 'https://fastandup.ae/offer' },
    ]);
    expect(event.whatsappGroupIds).toEqual([groupIds[0]]);
    const json = JSON.stringify(res.body);
    expect(json).not.toContain('SecretInvite1');
    expect(json).not.toContain('SECRET50');
  });

  test('edits to the saved sponsor show on the event, and a deleted one disappears', async () => {
    const created = await create({ sponsorIds: JSON.stringify([sponsorIds[1]]) });
    const id = created.body.data.event.eventId;
    const path = `/api/users/${org.userId}/sponsors/${sponsorIds[1]}`;

    await request(app).patch(path).set(as(org)).send({ title: 'Free grip and towel' });
    let res = await request(app).get(`/api/events/${id}`).set(as(player));
    expect(res.body.data.event.sponsors.map((s) => s.title)).toEqual(['Free grip and towel']);

    await request(app).delete(path).set(as(org));
    res = await request(app).get(`/api/events/${id}`).set(as(player));
    expect(res.body.data.event.sponsors).toEqual([]);
  });
});
