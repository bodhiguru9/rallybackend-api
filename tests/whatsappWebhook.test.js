/**
 * The WhatsApp webhook route: acknowledges Twilio first, hands the message to the engine,
 * and validates Twilio's signature. The engine's own behaviour is covered in whatsappEngine.test.js.
 */
const request = require('supertest');
const express = require('express');
const controller = require('../src/controllers/whatsappBot/webhook.controller');
const engine = require('../src/services/whatsappBot/engine');

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use('/api/whatsapp', require('../src/routes/whatsappBot.routes'));

const BOT = 'whatsapp:+14155238886';
let seq = 0;
const phone = () => `whatsapp:+9715${String(Date.now()).slice(-7)}${++seq}`;

afterEach(() => {
  controller.setDepsFactory();
  jest.restoreAllMocks();
});

describe('POST /api/whatsapp/webhook', () => {
  test('answers Twilio with an empty TwiML straight away, then replies through the Messages API', async () => {
    const sent = [];
    controller.setDepsFactory((msg) => ({
      sender: { sendAll: async (specs) => sent.push({ from: msg.to, to: msg.from, specs }) },
      llm: { isEnabled: () => false },
    }));
    const from = phone();

    const res = await request(app).post('/api/whatsapp/webhook').type('form').send({ From: from, To: BOT, Body: 'hi', MessageSid: 'SMhook1' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/xml/);
    expect(res.text).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');

    await controller.whenIdle();
    expect(sent).toHaveLength(1);
    expect(sent[0].from).toBe(BOT); // the reply comes from the number that was messaged
    expect(sent[0].to).toBe(from);
    expect(sent[0].specs[0].kind).toMatch(/list|text/);
  });

  test('a missing From is rejected', async () => {
    const res = await request(app).post('/api/whatsapp/webhook').type('form').send({ Body: 'hi' });
    expect(res.status).toBe(400);
  });

  test('an engine failure never surfaces to Twilio', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(engine, 'handleInbound').mockRejectedValue(new Error('boom'));
    controller.setDepsFactory(() => ({}));
    const res = await request(app).post('/api/whatsapp/webhook').type('form').send({ From: phone(), To: BOT, Body: 'hi' });
    expect(res.status).toBe(200);
    await controller.whenIdle();
    expect(console.error).toHaveBeenCalled();
  });
});

describe('normalizeInbound', () => {
  test('text, taps, pins and voice notes become one message shape', () => {
    expect(controller.normalizeInbound({ From: 'f', To: 't', Body: 'Smash Club', ButtonPayload: 'org:x|Smash Club', MessageSid: 'SM1' })).toMatchObject({
      from: 'f', to: 't', text: 'Smash Club', buttonPayload: 'org:x|Smash Club', messageSid: 'SM1', numMedia: 0, latitude: undefined,
    });
    expect(controller.normalizeInbound({ From: 'f', Latitude: '25.2', Longitude: '55.27', Address: 'Dubai', Label: 'Home' })).toMatchObject({
      latitude: 25.2, longitude: 55.27, address: 'Dubai', label: 'Home', text: '',
    });
    expect(controller.normalizeInbound({ From: 'f', NumMedia: '1', MediaUrl0: 'https://api.twilio.com/m', MediaContentType0: 'audio/ogg' })).toMatchObject({
      numMedia: 1, mediaUrl: 'https://api.twilio.com/m', mediaType: 'audio/ogg',
    });
    // a quick-reply tap whose Body is empty still carries the visible text
    expect(controller.normalizeInbound({ From: 'f', ButtonText: 'Near me', ButtonPayload: 'near:padel' }).text).toBe('Near me');
  });
});

describe('Twilio signature validation (outside the test environment)', () => {
  const realTwilio = jest.requireActual('twilio');
  const AUTH = 'test_auth_token_value';
  const URL = 'https://api.example.test/api/whatsapp/webhook';
  let saved;

  beforeEach(() => {
    saved = { ...process.env };
    process.env.NODE_ENV = 'production';
    process.env.TWILIO_AUTH_TOKEN = AUTH;
    process.env.WHATSAPP_WEBHOOK_URL = URL;
  });
  afterEach(() => {
    process.env = saved;
  });

  function controllerWithRealTwilio() {
    let isolated;
    jest.isolateModules(() => {
      jest.doMock('twilio', () => realTwilio);
      isolated = require('../src/controllers/whatsappBot/webhook.controller');
    });
    return isolated;
  }

  const fakeReq = (headers, body) => ({
    body,
    get: (h) => headers[h.toLowerCase()],
    protocol: 'https',
    originalUrl: '/api/whatsapp/webhook',
  });

  test('accepts a correctly signed request', () => {
    const { isValidTwilioRequest } = controllerWithRealTwilio();
    const body = { From: 'whatsapp:+971500000000', Body: 'hi' };
    const signature = realTwilio.getExpectedTwilioSignature(AUTH, URL, body);
    expect(isValidTwilioRequest(fakeReq({ 'x-twilio-signature': signature }, body))).toBe(true);
  });

  test('rejects missing, wrong, and tampered signatures', () => {
    const { isValidTwilioRequest } = controllerWithRealTwilio();
    const body = { From: 'whatsapp:+971500000000', Body: 'hi' };
    const signature = realTwilio.getExpectedTwilioSignature(AUTH, URL, body);
    expect(isValidTwilioRequest(fakeReq({}, body))).toBe(false);
    expect(isValidTwilioRequest(fakeReq({ 'x-twilio-signature': 'nope' }, body))).toBe(false);
    expect(isValidTwilioRequest(fakeReq({ 'x-twilio-signature': signature }, { ...body, Body: 'tampered' }))).toBe(false);
  });

  test('rejects everything when the auth token is not configured', () => {
    delete process.env.TWILIO_AUTH_TOKEN;
    const { isValidTwilioRequest } = controllerWithRealTwilio();
    expect(isValidTwilioRequest(fakeReq({ 'x-twilio-signature': 'x' }, {}))).toBe(false);
  });
});
