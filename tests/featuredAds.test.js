/**
 * Featured ads: admin CRUD behind the admin key, what the app sees, and the counters.
 * Runs against the sandboxed *_test collections with S3 mocked.
 */
jest.mock('../src/middleware/s3Upload', () => {
  const multer = require('multer');
  return {
    createS3Upload: ({ keyGenerator, maxSize }) => {
      const upload = multer({ limits: { fileSize: maxSize } });
      return {
        single: (field) => (req, res, next) => upload.single(field)(req, res, (err) => {
          if (err || !req.file) {return next(err);}
          return keyGenerator(req, req.file, (keyErr, key) => {
            if (keyErr) {return next(keyErr);}
            req.file.location = `https://test-bucket.s3.amazonaws.com/${key}`;
            return next();
          });
        }),
      };
    },
  };
});

// uuid is ESM-only and is pulled in by another controller on the admin router
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const express = require('express');
const { getDB } = require('../src/config/database');
const { parseBoundary } = require('../src/utils/ads');

process.env.ADMIN_API_KEY = 'test-admin-key';

const app = express();
app.use(express.json());
app.use('/api/admin', require('../src/routes/admin.routes'));
app.use('/api/ads', require('../src/routes/ads.routes'));

const admin = { 'X-Admin-Key': 'test-admin-key', 'X-Admin-Email': 'admin@test.com' };
const day = 24 * 3600 * 1000;
const inDays = (n) => new Date(Date.now() + n * day).toISOString();
const valid = (over = {}) => ({
  name: 'Hydration campaign',
  headline: 'Stay in the Game longer',
  subtitle: 'Free electrolyte pack with your next booking',
  cardImage: 'https://cdn.example.com/card.jpg',
  link: 'https://example.com/offer',
  endAt: inDays(7),
  ...over,
});
const create = (over) => request(app).post('/api/admin/ads').set(admin).send(valid(over));
const liveAds = async () => (await request(app).get('/api/ads?placement=featured')).body.data.ads;

beforeEach(async () => {
  await getDB().collection('ads').deleteMany({});
});

describe('admin', () => {
  test('needs the admin key', async () => {
    expect((await request(app).get('/api/admin/ads')).status).toBe(401);
    expect((await request(app).post('/api/admin/ads').send(valid())).status).toBe(401);
  });

  test('creates with defaults and records who made it', async () => {
    const res = await create();
    expect(res.status).toBe(201);
    expect(res.body.data.ad).toMatchObject({
      status: 'live', position: 2, cardButtonLabel: 'Claim Offer', fullButtonLabel: 'Buy Now',
      impressions: 0, opens: 0, linkClicks: 0, createdBy: 'admin@test.com',
    });
  });

  test.each([
    ['no name', { name: '' }],
    ['no card image', { cardImage: '' }],
    ['no expiry', { endAt: undefined }],
    ['http link', { link: 'http://example.com' }],
    ['javascript link', { link: 'javascript:alert(1)' }],
    ['expiry before start', { startAt: inDays(5), endAt: inDays(1) }],
    ['position 0', { position: 0 }],
  ])('rejects %s', async (_label, over) => {
    expect((await create(over)).status).toBe(400);
  });

  test('a date-only expiry lasts until the end of that day in Dubai', () => {
    expect(parseBoundary('2030-06-10', 'end').toISOString()).toBe('2030-06-10T19:59:59.999Z');
    expect(parseBoundary('2030-06-10', 'start').toISOString()).toBe('2030-06-09T20:00:00.000Z');
  });

  test('edits part of an ad without touching the rest', async () => {
    const { id } = (await create()).body.data.ad;
    const res = await request(app).put(`/api/admin/ads/${id}`).set(admin).send({ headline: 'New headline', link: null });
    expect(res.status).toBe(200);
    expect(res.body.data.ad).toMatchObject({ headline: 'New headline', link: null, name: 'Hydration campaign' });
  });

  test('will not move the expiry before the stored start date', async () => {
    const { id } = (await create({ startAt: inDays(3) })).body.data.ad;
    const res = await request(app).put(`/api/admin/ads/${id}`).set(admin).send({ endAt: inDays(1) });
    expect(res.status).toBe(400);
  });

  test('filters the list by status', async () => {
    await create({ name: 'live one' });
    await create({ name: 'later', startAt: inDays(2) });
    await create({ name: 'paused one', isActive: false });
    await getDB().collection('ads').insertOne({ name: 'old one', isActive: true, archivedAt: null, startAt: new Date(Date.now() - 10 * day), endAt: new Date(Date.now() - day), createdAt: new Date() });
    for (const [status, name] of [['live', 'live one'], ['scheduled', 'later'], ['paused', 'paused one'], ['expired', 'old one']]) {
      const res = await request(app).get(`/api/admin/ads?status=${status}`).set(admin);
      expect(res.body.data.ads.map((ad) => ad.name)).toEqual([name]);
    }
  });

  test('uploads a jpg and refuses an svg', async () => {
    const ok = await request(app).post('/api/admin/ads/image').set(admin).attach('image', Buffer.from('x'), 'card.jpg');
    expect(ok.status).toBe(200);
    expect(ok.body.data.url).toMatch(/\/ads\/.+\.jpg$/);
    const svg = await request(app).post('/api/admin/ads/image').set(admin).attach('image', Buffer.from('<svg/>'), 'card.svg');
    expect(svg.status).toBe(400);
  });
});

describe('what the app sees', () => {
  test('only live ads, ordered by position, without internal fields', async () => {
    await create({ headline: 'third', position: 3 });
    await create({ headline: 'first', position: 1 });
    await create({ headline: 'not yet', startAt: inDays(2) });
    await create({ headline: 'paused', isActive: false });
    const ads = await liveAds();
    expect(ads.map((ad) => ad.headline)).toEqual(['first', 'third']);
    expect(Object.keys(ads[0]).sort()).toEqual([
      'cardButtonLabel', 'cardImage', 'fullButtonLabel', 'fullImage', 'headline', 'id', 'link', 'position', 'subtitle',
    ]);
  });

  test('an ad disappears once it expires', async () => {
    await create();
    expect(await liveAds()).toHaveLength(1);
    await getDB().collection('ads').updateMany({}, { $set: { endAt: new Date(Date.now() - 1000) } });
    expect(await liveAds()).toEqual([]);
  });

  test('pause, resume and archive', async () => {
    const { id } = (await create()).body.data.ad;
    await request(app).patch(`/api/admin/ads/${id}/status`).set(admin).send({ isActive: false });
    expect(await liveAds()).toEqual([]);
    await request(app).patch(`/api/admin/ads/${id}/status`).set(admin).send({ isActive: true });
    expect(await liveAds()).toHaveLength(1);
    expect((await request(app).delete(`/api/admin/ads/${id}`).set(admin)).status).toBe(200);
    expect(await liveAds()).toEqual([]);
  });
});

describe('counters', () => {
  const track = (id, type) => request(app).post(`/api/ads/${id}/events`).send({ type });

  test('counts views, opens and link clicks', async () => {
    const { id } = (await create()).body.data.ad;
    await track(id, 'impression');
    await track(id, 'impression');
    await track(id, 'open');
    await track(id, 'click');
    const res = await request(app).get(`/api/admin/ads/${id}`).set(admin);
    expect(res.body.data.ad).toMatchObject({ impressions: 2, opens: 1, linkClicks: 1 });
  });

  test('does not count an ad that is paused, or an unknown type', async () => {
    const { id } = (await create({ isActive: false })).body.data.ad;
    expect((await track(id, 'click')).body.data.counted).toBe(false);
    expect((await track(id, 'constructor')).status).toBe(400);
  });

  test('players behind the same load balancer are throttled separately', async () => {
    const { id } = (await create()).body.data.ad;
    for (let i = 0; i < 40; i++) {
      const res = await track(id, 'impression').set('X-Forwarded-For', `10.0.0.${i + 1}`);
      expect(res.status).toBe(200);
    }
  });

  test('throttles a client hammering one counter', async () => {
    const { id } = (await create()).body.data.ad;
    let last;
    for (let i = 0; i < 32; i++) {
      last = await track(id, 'open');
    }
    expect(last.status).toBe(429);
  });
});
