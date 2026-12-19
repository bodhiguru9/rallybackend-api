/**
 * POST /api/upload/logo (sponsor and WhatsApp group logos) accepts a phone-sized photo, while
 * POST /api/upload/snaps keeps its 500 KB cap. S3 is mocked.
 */
jest.mock('../src/middleware/s3Upload', () => {
  const multer = require('multer');
  return {
    createS3Upload: ({ keyGenerator, maxSize }) => {
      const upload = multer({ limits: { fileSize: maxSize } });
      return {
        single: () => (req, res, next) => next(),
        fields: () => (req, res, next) => next(),
        array: (field, count) => (req, res, next) => upload.array(field, count)(req, res, (err) => {
          if (err || !req.files?.length) {return next(err);}
          req.files.forEach((file) => keyGenerator(req, file, (keyErr, key) => {
            file.key = key;
            file.location = `https://test-bucket.s3.amazonaws.com/${key}`;
          }));
          return next();
        }),
      };
    },
    getPublicUrl: (key) => key,
  };
});

const request = require('supertest');
const express = require('express');
const { createOrganiser, tokenFor } = require('./promo/helpers');

const app = express();
app.use('/api/upload', require('../src/routes/upload.routes'));
app.use(require('../src/middleware/errorHandler'));

const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const photo = Buffer.concat([jpegHeader, Buffer.alloc(1200 * 1024)]); // 1.2 MB

let org, realFetch;
beforeAll(async () => {
  org = await createOrganiser('Logo Org');
  realFetch = global.fetch;
  global.fetch = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => jpegHeader });
});
afterAll(() => {
  global.fetch = realFetch;
});

const upload = (path, buffer) => request(app)
  .post(`/api/upload/${path}`)
  .set({ Authorization: `Bearer ${tokenFor(org)}` })
  .attach('images', buffer, { filename: 'logo.jpg', contentType: 'image/jpeg' });

test('a 1.2 MB logo uploads into the organiser\'s own folder', async () => {
  const res = await upload('logo', photo);
  expect(res.status).toBe(200);
  expect(res.body.data.urls).toHaveLength(1);
  expect(res.body.data.urls[0]).toContain(`/snaps/${org.userId}/`);
});

test('snaps still reject a 1.2 MB file', async () => {
  const res = await upload('snaps', photo);
  expect(res.status).not.toBe(200);
  expect(JSON.stringify(res.body)).toMatch(/too large/i);
});

test('a logo over 5 MB is rejected', async () => {
  const res = await upload('logo', Buffer.concat([jpegHeader, Buffer.alloc(6 * 1024 * 1024)]));
  expect(res.status).not.toBe(200);
});

test('needs a logged-in user', async () => {
  const res = await request(app).post('/api/upload/logo');
  expect(res.status).toBe(401);
});
