/**
 * Organiser WhatsApp groups and sponsors (profile settings CRUD).
 * Runs against the sandboxed *_test collections with S3 mocked.
 */
jest.mock('../src/config/s3', () => ({
  s3Client: { send: jest.fn().mockResolvedValue({}) },
  S3_CONFIG: { bucket: 'test-bucket' },
  createS3Upload: () => ({
    single: () => (req, res, next) => next(),
    array: () => (req, res, next) => next(),
    fields: () => (req, res, next) => next(),
  }),
}));

const request = require('supertest');
const express = require('express');
const { createOrganiser, createPlayer, tokenFor } = require('./promo/helpers');

const app = express();
app.use(express.json());
app.use('/api/users', require('../src/routes/user.routes'));

const as = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });
const snap = (user, name = 'logo.jpg') => `https://test-bucket.s3.amazonaws.com/snaps/${user.userId}/${name}`;
const invite = (code = 'AbC123') => `https://chat.whatsapp.com/${code}`;

describe('WhatsApp groups (profile)', () => {
  let org, other, player;
  beforeAll(async () => {
    org = await createOrganiser('Groups Org');
    other = await createOrganiser('Other Org');
    player = await createPlayer();
  });

  const path = () => `/api/users/${org.userId}/whatsapp-groups`;

  test('owner can add, list, edit and delete', async () => {
    const added = await request(app).post(path()).set(as(org)).send({ name: 'Tuesday Cricket', link: invite(), image: snap(org) });
    expect(added.status).toBe(201);
    const id = added.body.data.whatsappGroups[0].id;

    const listed = await request(app).get(path()).set(as(player));
    expect(listed.status).toBe(200);
    expect(listed.body.data.whatsappGroups).toHaveLength(1);

    const edited = await request(app).patch(`${path()}/${id}`).set(as(org)).send({ name: 'Wednesday Cricket' });
    expect(edited.status).toBe(200);
    expect(edited.body.data.whatsappGroups[0]).toMatchObject({ name: 'Wednesday Cricket', link: invite(), image: snap(org) });

    const deleted = await request(app).delete(`${path()}/${id}`).set(as(org));
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.whatsappGroups).toEqual([]);
  });

  test('only the owner can write, only logged-in users can read', async () => {
    expect((await request(app).post(path()).set(as(other)).send({ name: 'x', link: invite() })).status).toBe(403);
    expect((await request(app).post(path()).set(as(player)).send({ name: 'x', link: invite() })).status).toBe(403);
    expect((await request(app).get(path())).status).toBe(401);
  });

  test('rejects a non-WhatsApp link and an image owned by someone else', async () => {
    expect((await request(app).post(path()).set(as(org)).send({ name: 'x', link: 'https://example.com' })).status).toBe(400);
    expect((await request(app).post(path()).set(as(org)).send({ name: 'x', link: invite(), image: snap(other) })).status).toBe(400);
  });

  test('stops at 5 groups', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await request(app).post(path()).set(as(org)).send({ name: `G${i}`, link: invite(`code${i}`) })).status).toBe(201);
    }
    expect((await request(app).post(path()).set(as(org)).send({ name: 'G6', link: invite('six') })).status).toBe(409);
  });
});

describe('Sponsors (profile)', () => {
  let org, other, player;
  beforeAll(async () => {
    org = await createOrganiser('Sponsor Org');
    other = await createOrganiser('Other Sponsor Org');
    player = await createPlayer();
  });

  const path = () => `/api/users/${org.userId}/sponsors`;

  test('owner can add, list, edit and delete', async () => {
    const added = await request(app).post(path()).set(as(org))
      .send({ title: 'Get 15% off', instagram: '@fastnup', description: 'Electrolytes', image: snap(org) });
    expect(added.status).toBe(201);
    const sponsor = added.body.data.sponsors[0];
    expect(sponsor).toMatchObject({ title: 'Get 15% off', instagram: 'fastnup', description: 'Electrolytes', image: snap(org) });

    const listed = await request(app).get(path()).set(as(org));
    expect(listed.status).toBe(200);
    expect(listed.body.data.sponsors).toHaveLength(1);

    const edited = await request(app).patch(`${path()}/${sponsor.id}`).set(as(org)).send({ title: 'Get 20% off', instagram: null });
    expect(edited.status).toBe(200);
    expect(edited.body.data.sponsors[0]).toMatchObject({ title: 'Get 20% off', instagram: null, description: 'Electrolytes' });

    const deleted = await request(app).delete(`${path()}/${sponsor.id}`).set(as(org));
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.sponsors).toEqual([]);
  });

  test('only the owner can write, only logged-in users can read', async () => {
    expect((await request(app).post(path()).set(as(other)).send({ title: 'x' })).status).toBe(403);
    expect((await request(app).post(path()).set(as(player)).send({ title: 'x' })).status).toBe(403);
    expect((await request(app).get(path())).status).toBe(401);
  });

  test('stops at 5 sponsors', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await request(app).post(path()).set(as(org)).send({ title: `S${i}` })).status).toBe(201);
    }
    expect((await request(app).post(path()).set(as(org)).send({ title: 'S6' })).status).toBe(409);
  });

  test('sponsors and invite links are not in the public profile', async () => {
    const res = await request(app).get(`/api/users/${org.userId}`);
    expect(res.status).toBe(200);
    const json = JSON.stringify(res.body);
    expect(json).not.toContain('"sponsors"');
    expect(json).not.toContain('"whatsappGroups"');
  });
});
