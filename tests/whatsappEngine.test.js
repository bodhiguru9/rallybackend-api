/**
 * WhatsApp bot conversation engine against the sandboxed *_test collections (tests/setup.js):
 * real event queries and conversation state; Twilio and OpenAI are replaced by fakes.
 */
const { ObjectId } = require('mongodb');
const { getDB } = require('../src/config/database');
const engine = require('../src/services/whatsappBot/engine');
const { dubaiStartOfDay } = require('../src/services/whatsappBot/dubaiTime');
const { keyFor, COLLECTION } = require('../src/services/whatsappBot/state');

const HOUR = 60 * 60 * 1000;
const TAG = `wa${Date.now()}`;
const SECRET_EMAIL = 'organiser-secret@example.com';
const BOT_NUMBER = 'whatsapp:+14155238886';

let seq = 0;
const newPhone = () => `whatsapp:+9715${String(Date.now()).slice(-6)}${String(++seq).padStart(2, '0')}`;

/** A Dubai day offset from today, at the given Dubai hour, as an instant. */
const dayAt = (days, hour) => new Date(dubaiStartOfDay(new Date(), days).getTime() + hour * HOUR);

async function seedEvent(overrides = {}) {
  seq += 1;
  const doc = {
    eventId: `E88${seq}${String(Date.now()).slice(-4)}`,
    eventName: `${TAG} Event ${seq}`,
    eventSports: ['Football'],
    eventDateTime: dayAt(1, 19),
    eventEndDateTime: dayAt(1, 20),
    eventLocation: 'Dubai Sports City',
    eventPricePerGuest: 60,
    eventMaxGuest: 10,
    IsPrivateEvent: false,
    eventStatus: 'upcoming',
    eventCreatorName: 'Some Organiser',
    eventCreatorEmail: SECRET_EMAIL,
    eventFrequency: [],
    createdAt: new Date(),
    ...overrides,
  };
  Object.keys(doc).forEach((k) => doc[k] === undefined && delete doc[k]);
  await getDB().collection('events').insertOne(doc);
  return doc;
}

/** A fake conversation: say() sends one inbound message and returns the specs the bot replied with. */
function bot(options = {}) {
  const phone = newPhone();
  const sent = [];
  const sender = options.sender || { sendAll: jest.fn(async (specs) => { sent.push(...specs); }) };
  const llm = options.llm || { isEnabled: () => false, parseMessage: jest.fn(), transcribe: jest.fn() };
  let sid = 0;
  async function say(partial) {
    const before = sent.length;
    await engine.handleInbound(
      { from: phone, to: BOT_NUMBER, messageSid: `SM${TAG}${phone.slice(-4)}${++sid}`, ...(typeof partial === 'string' ? { text: partial } : partial) },
      { sender, llm, sendTyping: options.sendTyping, downloadMedia: options.downloadMedia }
    );
    return sent.slice(before);
  }
  const tap = (id, title = 'x') => say({ buttonPayload: id, text: title });
  return { say, tap, sent, phone, sender, llm };
}

const items = (spec) => spec.items.map((i) => i.title.toLowerCase());
const buttonTitles = (spec) => spec.buttons.map((b) => b.title);

const S = `${TAG}ball`; // main sport
const sportLabel = S.replace(/\b\w/g, (c) => c.toUpperCase());
const NAMES = {};
const ALPHA = new ObjectId();
const BETA = new ObjectId();

beforeAll(async () => {
  const db = getDB();
  await db.collection('events').deleteMany({ eventName: { $regex: `^${TAG}` } });
  const mk = async (key, over) => {
    NAMES[key] = `${TAG} ${key}`;
    return seedEvent({ eventName: NAMES[key], eventSports: [S], ...over });
  };
  await mk('A', { creatorId: ALPHA, eventCreatorName: 'Alpha Club', eventLocation: 'Al Barsha 1, Dubai', eventDateTime: dayAt(1, 19), eventPricePerGuest: 40, eventLatitude: 25.1127, eventLongitude: 55.2 });
  await mk('B', { creatorId: ALPHA, eventCreatorName: 'Alpha Club', eventLocation: 'JLT Cluster D, Dubai', eventDateTime: dayAt(1, 21), eventPricePerGuest: 50, eventLatitude: 25.075, eventLongitude: 55.145 });
  await mk('C', { creatorId: BETA, eventCreatorName: 'Beta Squad', eventLocation: 'Al Quoz', eventDateTime: dayAt(2, 10), eventPricePerGuest: 45 });
  await mk('D', { creatorId: ALPHA, eventCreatorName: 'Alpha Club', eventLocation: 'Al Barsha 1, Dubai', eventDateTime: dayAt(3, 19), eventPricePerGuest: 55, eventLatitude: 25.1127, eventLongitude: 55.2 });
  // None of these may ever be shown:
  await mk('PRIVATE', { IsPrivateEvent: true, eventCreatorName: 'Secret Org' });
  await mk('DRAFT', { eventStatus: 'draft' });
  await mk('CANCELLED', { eventStatus: 'cancelled' });
  await mk('PAST', { eventDateTime: new Date(Date.now() - 48 * HOUR) });
  await mk('LEGACYPRIVATE', { IsPrivateEvent: undefined, visibility: 'private' });

  // Two organisers who happen to share a display name must stay two organisers
  const twinA = new ObjectId();
  const twinB = new ObjectId();
  await seedEvent({ eventName: `${TAG} twin1`, eventSports: [`${TAG}twins`], creatorId: twinA, eventCreatorName: 'Twin Club' });
  await seedEvent({ eventName: `${TAG} twin2`, eventSports: [`${TAG}twins`], creatorId: twinB, eventCreatorName: 'Twin Club' });
  // A sport with 4 events, none for a few days: widening "tomorrow" gives more than one page
  for (let i = 0; i < 4; i += 1) {
    await seedEvent({ eventName: `${TAG} wide${i}`, eventSports: [`${TAG}wide`], eventDateTime: dayAt(3, 17 + i), creatorId: BETA, eventCreatorName: 'Beta Squad' });
  }
  // A sport with a single event, three days out (for the "closest games" fallback)
  await seedEvent({ eventName: `${TAG} far`, eventSports: [`${TAG}far`], eventDateTime: dayAt(3, 19), eventCreatorName: 'Far Club' });
  // A sport whose events have no coordinates (for "near me" before the app sends them)
  await seedEvent({ eventName: `${TAG} nocoords`, eventSports: [`${TAG}nocoords`], eventDateTime: dayAt(1, 19), eventCreatorName: 'NC Club' });
});

beforeEach(() => {
  engine.clearCaches();
  delete process.env.WHATSAPP_AGENT_DAILY_LIMIT;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('greeting and sport list', () => {
  test('Hi shows a list of sports with session counts, only from public upcoming events', async () => {
    const b = bot();
    const [spec] = await b.say('Hi');
    expect(spec.kind).toBe('list');
    expect(spec.button).toBe('Choose a sport');
    expect(spec.body).toContain('Choose your sport below');
    const mine = spec.items.find((i) => i.title.toLowerCase() === S.toLowerCase());
    expect(mine).toBeDefined();
    expect(mine.description).toBe('4 sessions'); // A, B, C, D: not the private / draft / cancelled / past ones
    expect(mine.id).toBe(`sport:${S}`);
    expect(spec.items.length).toBeLessThanOrEqual(10);
  });

  test('nothing personal about organisers ever leaves the engine', async () => {
    const b = bot();
    await b.say('Hi');
    await b.tap(`sport:${S}`);
    await b.tap(`orgs:${S}`);
    const all = JSON.stringify(b.sent);
    expect(all).not.toContain(SECRET_EMAIL);
    expect(all).not.toContain('Secret Org');
    expect(all).not.toMatch(/PRIVATE|DRAFT|CANCELLED|PAST|LEGACYPRIVATE/);
  });
});

describe('a sport, its organisers and paging', () => {
  test('event links ignore APP_BASE_URL (production sets it to rallysports.ae for other features)', async () => {
    const saved = { app: process.env.APP_BASE_URL, link: process.env.WHATSAPP_EVENT_LINK_BASE };
    try {
      process.env.APP_BASE_URL = 'https://rallysports.ae';
      delete process.env.WHATSAPP_EVENT_LINK_BASE;
      let [spec] = await bot().tap(`sport:${S}`);
      expect(spec.body).toMatch(/https:\/\/backend2\.rallysports\.ae\/event\/E88/);
      expect(spec.body).not.toMatch(/https:\/\/rallysports\.ae\/event/);

      process.env.WHATSAPP_EVENT_LINK_BASE = 'https://links.example.test/';
      [spec] = await bot().tap(`sport:${S}`);
      expect(spec.body).toContain('https://links.example.test/event/E88');
    } finally {
      if (saved.app === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = saved.app;
      if (saved.link === undefined) delete process.env.WHATSAPP_EVENT_LINK_BASE; else process.env.WHATSAPP_EVENT_LINK_BASE = saved.link;
    }
  });

  test('tapping a sport shows the soonest three with links, and navigation buttons', async () => {
    const b = bot();
    const [spec] = await b.tap(`sport:${S}`);
    expect(spec.kind).toBe('buttons');
    expect(spec.body).toContain(`*${sportLabel} · next 30 days*`);
    expect(spec.body).toContain('4 sessions. Coming up first:');
    expect(spec.body).toContain(NAMES.A);
    expect(spec.body).toContain(NAMES.B);
    expect(spec.body).toContain(NAMES.C);
    expect(spec.body).not.toContain(NAMES.D); // the fourth is on the next page
    expect(spec.body).toMatch(/https:\/\/backend2\.rallysports\.ae\/event\/E88/);
    expect(spec.body).toContain('Want to narrow it down?');
    expect(buttonTitles(spec)).toEqual(['More sessions', 'By organiser', 'Near me']);
    spec.buttons.forEach((x) => expect(x.title.length).toBeLessThanOrEqual(20));
  });

  test('"More sessions" shows the next page, then the button goes away', async () => {
    const b = bot();
    await b.tap(`sport:${S}`);
    const [more] = await b.tap('more');
    expect(more.body).toContain('More sessions:');
    expect(more.body).toContain(NAMES.D);
    expect(more.body).not.toContain(NAMES.A);
    expect(buttonTitles(more)).not.toContain('More sessions');
  });

  test('"By organiser" lists organisers with most sessions first', async () => {
    const b = bot();
    await b.tap(`sport:${S}`);
    const [spec] = await b.tap(`orgs:${S}`);
    expect(spec.kind).toBe('list');
    expect(spec.body).toMatch(/^2 .* organisers have sessions this week/);
    expect(items(spec)).toEqual(['alpha club', 'beta squad']);
    expect(spec.items[0].description).toBe('3 sessions · Al Barsha 1');
    expect(spec.items[0].id).toBe(`org:${S}|${ALPHA}`); // the organiser's id, not their (shareable, changeable) name
  });

  test('two organisers with the same display name are two choices', async () => {
    const [spec] = await bot().tap(`orgs:${TAG}twins`);
    expect(items(spec)).toEqual(['twin club', 'twin club']);
    expect(new Set(spec.items.map((i) => i.id)).size).toBe(2);
    const [one] = await bot().tap(spec.items[0].id);
    expect(one.body).toContain('Twin Club');
    expect(one.body).toContain('1 session.');
  });

  test('choosing an organiser shows only their sessions', async () => {
    const b = bot();
    const [spec] = await b.tap(`org:${S}|${ALPHA}`);
    expect(spec.body).toContain('Alpha Club');
    expect(spec.body).toContain(NAMES.A);
    expect(spec.body).not.toContain(NAMES.C);
    expect(buttonTitles(spec)).toContain('Other organiser');
  });

  test('a made-up organiser id shows nothing instead of failing', async () => {
    const [spec] = await bot().tap(`org:${S}|not-an-id`);
    expect(spec.kind).toBe('list'); // back to the sports
  });

  test('a list choice that comes back as the visible title (no id) still works', async () => {
    const b = bot();
    await b.tap(`orgs:${S}`);
    const [spec] = await b.say('Alpha Club');
    expect(spec.body).toContain(NAMES.A);
    expect(spec.body).not.toContain(NAMES.C);
  });

  test('"Other sport" goes back to the sport list', async () => {
    const b = bot();
    const [spec] = await b.tap('sports');
    expect(spec.kind).toBe('list');
  });
});

describe('typing a request', () => {
  test('a short refinement ("tomorrow") applies to the current sport without calling OpenAI', async () => {
    const b = bot();
    await b.tap(`sport:${S}`);
    const [spec] = await b.say('tomorrow');
    expect(spec.body).toContain(`*${sportLabel} · Tomorrow*`);
    expect(spec.body).toContain(NAMES.A);
    expect(spec.body).toContain(NAMES.B);
    expect(spec.body).not.toContain(NAMES.C); // day after tomorrow
    expect(b.llm.parseMessage).not.toHaveBeenCalled();
  });

  test('a bare sport name is answered with rules, instantly', async () => {
    const b = bot();
    const [spec] = await b.say(S);
    expect(spec.body).toContain('4 sessions');
    expect(b.llm.parseMessage).not.toHaveBeenCalled();
  });

  test('"badminton near al barsha after 7": one OpenAI call, the model\'s filters are used', async () => {
    const llm = {
      isEnabled: () => true,
      parseMessage: jest.fn().mockResolvedValue({
        intent: 'search', sport: S, date_from: null, date_to: null, time_of_day: null, after_hour: 19,
        min_price: null, max_price: null, area: 'Al Barsha', near_me: false, organiser: null, refine: false,
      }),
    };
    const b = bot({ llm });
    const [spec] = await b.say(`${S} near al barsha after 7`);
    expect(llm.parseMessage).toHaveBeenCalledTimes(1);
    expect(llm.parseMessage.mock.calls[0][0].sports).toContain(sportLabel);
    expect(spec.body).toContain(`*${sportLabel} · near Al Barsha · after 7 PM*`);
    expect(spec.body).toContain(NAMES.A);
    expect(spec.body).toContain(NAMES.D);
    expect(spec.body).not.toContain(NAMES.B); // JLT
    expect(spec.body).not.toContain(NAMES.C); // morning, Al Quoz
  });

  test('if OpenAI fails the built-in parser still finds the same events', async () => {
    const llm = { isEnabled: () => true, parseMessage: jest.fn().mockResolvedValue(null) };
    const b = bot({ llm });
    const [spec] = await b.say(`${S} near al barsha after 7`);
    expect(llm.parseMessage).toHaveBeenCalledTimes(1);
    expect(spec.body).toContain(NAMES.A);
    expect(spec.body).not.toContain(NAMES.B);
  });

  test('a sport Rally does not have gets the list of what is on, not an error', async () => {
    const llm = {
      isEnabled: () => true,
      parseMessage: jest.fn().mockResolvedValue({
        intent: 'search', sport: 'curling', date_from: null, date_to: null, time_of_day: null, after_hour: null,
        min_price: null, max_price: null, area: null, near_me: false, organiser: null, refine: false,
      }),
    };
    const [spec] = await bot({ llm }).say('any curling this week please');
    expect(spec.kind).toBe('list');
    expect(spec.body).toContain('couldn\'t find any curling');
  });

  test('something it cannot read gets the sport list, never an apology', async () => {
    const [spec] = await bot().say('tell me a joke please');
    expect(spec.kind).toBe('list');
    expect(spec.body).toContain('didn\'t quite get that');
  });

  test('when the model says it is not about sport, a stray place name is not treated as an area', async () => {
    const llm = {
      isEnabled: () => true,
      parseMessage: jest.fn().mockResolvedValue({
        intent: 'other', sport: null, date_from: null, date_to: null, time_of_day: null, after_hour: null,
        min_price: null, max_price: null, area: null, near_me: false, organiser: null, refine: false,
      }),
    };
    const [spec] = await bot({ llm }).say('what is the weather like in paris');
    expect(spec.kind).toBe('list');
    expect(spec.body).toContain('didn\'t quite get that');
  });

  test('typing a sport name that was just offered, with more words, is a new request, not a tap', async () => {
    const b = bot();
    await b.say('Hi');
    const [spec] = await b.say(`${S} near me`);
    expect(spec.buttons.map((x) => x.title)).toContain('Send location'); // it asked where "near me" is
  });

  test('a search with no sport ("all events on the 25th") shows events, never the sport list, and drops the old sport', async () => {
    const day = dayAt(20, 4);
    const n = new Date(day.getTime() + 4 * HOUR).getUTCDate();
    const only = await seedEvent({ eventName: `${TAG} nosport`, eventSports: [`${TAG}anysport`], eventDateTime: day });
    const b = bot();
    await b.tap(`sport:${S}`); // a football-like search is going on
    const [spec] = await b.say(`all events on the ${n}th`);
    expect(spec.kind).toBe('buttons');
    expect(spec.body).toContain(only.eventName);
    expect(spec.body).not.toContain(NAMES.A);
  });

  test('"evening" is anything from 12 PM on, "night" is from 6 PM', async () => {
    const day = dayAt(21, 0);
    const n = new Date(day.getTime() + 4 * HOUR).getUTCDate();
    const sport = `${TAG}bands`;
    await seedEvent({ eventName: `${TAG} noonish`, eventSports: [sport], eventDateTime: dayAt(21, 13) });
    await seedEvent({ eventName: `${TAG} latish`, eventSports: [sport], eventDateTime: dayAt(21, 21) });
    await seedEvent({ eventName: `${TAG} morningish`, eventSports: [sport], eventDateTime: dayAt(21, 9) });
    engine.clearCaches();
    const evening = await bot().say(`${sport} on the ${n}th evening`);
    expect(evening[0].body).toContain(`${TAG} noonish`);
    expect(evening[0].body).toContain(`${TAG} latish`);
    expect(evening[0].body).not.toContain(`${TAG} morningish`);
    const night = await bot().say(`${sport} on the ${n}th night`);
    expect(night[0].body).toContain(`${TAG} latish`);
    expect(night[0].body).not.toContain(`${TAG} noonish`);
  });

  test('the menu and searches look 30 days ahead, not 7', async () => {
    const sport = `${TAG}month`;
    await seedEvent({ eventName: `${TAG} three weeks`, eventSports: [sport], eventDateTime: dayAt(22, 19) });
    engine.clearCaches();
    const [menu] = await bot().say('Hi');
    const row = menu.items.find((i) => i.title.toLowerCase() === sport.toLowerCase());
    expect(row).toBeDefined();
    expect(row.description).toBe('1 session');
    const [res] = await bot().say(sport);
    expect(res.body).toContain(`${TAG} three weeks`);
  });

  test('the sport menu says which sports are on Rally and that others are not active', async () => {
    const [menu] = await bot().say('Hi');
    expect(menu.body).toContain('Sports on Rally right now:');
    expect(menu.body).toContain("Other sports aren't active yet.");
  });

  test('a price filter is applied', async () => {
    const [spec] = await bot().say(`${S} under 45`);
    expect(spec.body).toContain(NAMES.A); // 40
    expect(spec.body).not.toContain(NAMES.B); // 50
  });
});

describe('never "no events found"', () => {
  test('nothing tomorrow: says so, then shows the closest games', async () => {
    const b = bot();
    await b.tap(`sport:${TAG}far`);
    const [spec] = await b.say('tomorrow');
    expect(spec.body).toContain(`*No ${TAG}far tomorrow. Closest games:*`);
    expect(spec.body).toContain(`${TAG} far`);
    expect(spec.body).toContain('https://backend2.rallysports.ae/event/');
  });

  test('nothing in that area: shows the sport elsewhere', async () => {
    const [spec] = await bot().say(`${S} near narnia`);
    expect(spec.body).toContain('*Nothing near Narnia.');
    expect(spec.body).toContain(NAMES.A);
  });
});

describe('paging', () => {
  test('"More sessions" after a widened search continues the widened search', async () => {
    const b = bot();
    await b.tap(`sport:${TAG}wide`); // 4 events, all three days out (inside the default 7 days)
    const [wide] = await b.say('tomorrow'); // nothing tomorrow: widened to the closest games
    expect(wide.body).toContain('Closest games:');
    expect(wide.body).toContain(`${TAG} wide0`);
    expect(buttonTitles(wide)).toContain('More sessions');
    const [more] = await b.tap('more');
    expect(more.body).not.toContain('couldn\'t find');
    expect(more.body).toContain(`${TAG} wide3`); // the fourth event
    expect(more.body).not.toContain(`${TAG} wide0`);
  });

  test('a typed refinement after paging still builds on what the person originally asked for', async () => {
    const b = bot();
    await b.tap(`sport:${S}`);
    await b.tap('more');
    const [spec] = await b.say('tomorrow');
    expect(spec.body).toContain(`*${sportLabel} · Tomorrow*`);
  });
});

describe('near me', () => {
  const pinAt = (lat, lng) => ({ latitude: lat, longitude: lng, address: 'Somewhere', text: '' });

  test('asks for a location first, then lists the nearest events first with distances', async () => {
    const b = bot();
    await b.tap(`sport:${S}`);
    const [ask] = await b.tap(`near:${S}`);
    expect(buttonTitles(ask)).toEqual(['Send location', 'Type my area', 'Anywhere']);
    expect(ask.body).toContain('Share your location');

    const [spec] = await b.say(pinAt(25.0751, 55.1451)); // in JLT
    expect(spec.body).toContain(`*${sportLabel} · near you*`);
    expect(spec.body.indexOf(NAMES.B)).toBeGreaterThan(-1);
    expect(spec.body.indexOf(NAMES.B)).toBeLessThan(spec.body.indexOf(NAMES.A)); // JLT event first
    expect(spec.body).toMatch(/\d\.\d km/);
  });

  test('the location is remembered, so the next "near me" does not ask again', async () => {
    const b = bot();
    await b.say(pinAt(25.0751, 55.1451));
    const [spec] = await b.say(`${S} near me`);
    expect(spec.body).toContain('km');
  });

  test('while no event has a map position, "near me" is not offered and never asks for a location', async () => {
    const b = bot();
    const [sport] = await b.tap(`sport:${TAG}nocoords`);
    expect(buttonTitles(sport)).not.toContain('Near me');
    // asking for it anyway is answered straight away, honestly, with the soonest events
    const [asked] = await b.say(`${TAG}nocoords near me`);
    expect(asked.body).toContain('can\'t measure distances');
    expect(asked.body).toContain(`${TAG} nocoords`);
    expect(buttonTitles(asked)).not.toContain('Send location');
    // and so is a shared pin
    const [pinned] = await b.say(pinAt(25.0751, 55.1451));
    expect(pinned.body).toContain('can\'t measure distances');
  });

  test('"Send location" explains how, "Anywhere" skips it, "Type my area" asks for one', async () => {
    const b = bot();
    await b.tap(`sport:${S}`);
    await b.tap(`near:${S}`);
    const [how] = await b.tap('locmsg');
    expect(how.body).toContain('Location');
    const [anywhere] = await b.tap('anywhere');
    expect(anywhere.body).toContain(NAMES.A);

    await b.tap(`near:${S}`);
    const [ask] = await b.tap('area');
    expect(ask.body).toContain('Which area?');
    const [spec] = await b.say('JLT');
    expect(spec.body).toContain('near JLT');
    expect(spec.body).toContain(NAMES.B);
    expect(spec.body).not.toContain(NAMES.A);
  });

  test('a location pin with no search going on offers the sports', async () => {
    const [spec] = await bot().say(pinAt(25.0751, 55.1451));
    expect(spec.kind).toBe('list');
    expect(spec.body).toContain('Got your location');
  });

  test('"forget my location" really forgets it', async () => {
    const b = bot();
    await b.say(pinAt(25.0751, 55.1451));
    const [spec] = await b.say('forget my location');
    expect(spec.body).toContain('forgotten');
    const doc = await getDB().collection(COLLECTION).findOne({ _id: `engine:${keyFor(b.phone)}` });
    expect(doc.ctx.location).toBeNull();
  });

  test('an unreadable pin is refused politely', async () => {
    const [spec] = await bot().say({ latitude: 0, longitude: 0 });
    expect(spec.body).toContain('couldn\'t read that location');
  });
});

describe('voice notes', () => {
  const voice = { mediaUrl: 'https://api.twilio.com/2010-04-01/Accounts/ACx/Messages/MM1/Media/ME1', mediaType: 'audio/ogg', numMedia: 1, text: '' };
  const llmWith = (transcript) => ({
    isEnabled: () => true,
    parseMessage: jest.fn(),
    transcribe: jest.fn().mockResolvedValue(transcript),
  });

  test('transcribed, echoed back, and offered nearest-first', async () => {
    const llm = llmWith(`${S} tomorrow`);
    const downloadMedia = jest.fn().mockResolvedValue(Buffer.from('audio'));
    const b = bot({ llm, downloadMedia });
    const [ask] = await b.say(voice);
    expect(downloadMedia).toHaveBeenCalledWith(voice.mediaUrl);
    expect(llm.transcribe).toHaveBeenCalledWith({ buffer: Buffer.from('audio'), mime: 'audio/ogg' });
    expect(ask.body).toContain(`Got it: *${sportLabel} · Tomorrow*`);
    expect(buttonTitles(ask)).toEqual(['Send location', 'Anywhere']);

    const [spec] = await b.say({ latitude: 25.0751, longitude: 55.1451, text: '' });
    expect(spec.body.indexOf(NAMES.B)).toBeLessThan(spec.body.indexOf(NAMES.A));
  });

  test('with no map positions yet, a voice note goes straight to results (no dead-end location question)', async () => {
    const b = bot({ llm: llmWith(`${TAG}nocoords tomorrow`), downloadMedia: jest.fn().mockResolvedValue(Buffer.from('a')) });
    const [spec] = await b.say(voice);
    expect(spec.body).toContain(`${TAG} nocoords`);
    expect(spec.body).not.toContain('nearest courts');
  });

  test('"Anywhere" shows the events without distances', async () => {
    const b = bot({ llm: llmWith(`${S} tomorrow`), downloadMedia: jest.fn().mockResolvedValue(Buffer.from('a')) });
    await b.say(voice);
    const [spec] = await b.tap('anywhere');
    expect(spec.body).toContain(NAMES.A);
    expect(spec.body).not.toContain(' km');
  });

  test('without an OpenAI key a voice note gets a clear answer', async () => {
    const [spec] = await bot().say(voice);
    expect(spec.body).toContain('can\'t listen to voice notes');
  });

  test('a failed download or transcription does not break the chat', async () => {
    const llm = llmWith('');
    llm.transcribe.mockRejectedValue(new Error('boom'));
    const [spec] = await bot({ llm, downloadMedia: jest.fn().mockResolvedValue(Buffer.from('a')) }).say(voice);
    expect(spec.body).toContain('couldn\'t make out');
  });

  test('a photo or sticker gets a hint about what the bot can read', async () => {
    const [spec] = await bot().say({ numMedia: 1, mediaUrl: 'https://api.twilio.com/x', mediaType: 'image/jpeg', text: '' });
    expect(spec.body).toContain('voice notes and locations');
  });
});

describe('limits, retries and failures', () => {
  test('after the daily limit OpenAI is not called, but messages the rules understand still work', async () => {
    process.env.WHATSAPP_AGENT_DAILY_LIMIT = '1';
    const llm = {
      isEnabled: () => true,
      parseMessage: jest.fn().mockResolvedValue({
        intent: 'search', sport: S, date_from: null, date_to: null, time_of_day: null, after_hour: null,
        min_price: null, max_price: null, area: null, near_me: false, organiser: null, refine: false,
      }),
    };
    const b = bot({ llm });
    await b.say(`${S} near al barsha after 7`); // uses the one allowed call
    expect(llm.parseMessage).toHaveBeenCalledTimes(1);
    const [spec] = await b.say(`${S} near al barsha after 7`); // over the limit: the rules cover it
    expect(llm.parseMessage).toHaveBeenCalledTimes(1);
    expect(spec.body).toContain(NAMES.A);
    const [limit] = await b.say('blah blah blah blah blah');
    expect(limit.body).toContain('We\'ve chatted a lot today');
  });

  test('a voice note counts once against the daily limit, not twice', async () => {
    process.env.WHATSAPP_AGENT_DAILY_LIMIT = '2';
    const filters = {
      intent: 'search', sport: S, date_from: null, date_to: null, time_of_day: null, after_hour: 19,
      min_price: null, max_price: null, area: 'Al Barsha', near_me: false, organiser: null, refine: false,
    };
    const llm = {
      isEnabled: () => true,
      parseMessage: jest.fn().mockResolvedValue(filters),
      transcribe: jest.fn().mockResolvedValue(`${S} near al barsha after 7`),
    };
    const b = bot({ llm, downloadMedia: jest.fn().mockResolvedValue(Buffer.from('a')) });
    await b.say({ mediaUrl: 'https://api.twilio.com/x', mediaType: 'audio/ogg', numMedia: 1, text: '' });
    expect(llm.parseMessage).toHaveBeenCalledTimes(1);
    const [typed] = await b.say(`${S} near al barsha after 7`); // the 2nd allowed message
    expect(llm.parseMessage).toHaveBeenCalledTimes(2);
    expect(typed.body).toContain(NAMES.A);
  });

  test('taps never count against the daily limit or call OpenAI', async () => {
    process.env.WHATSAPP_AGENT_DAILY_LIMIT = '1';
    const b = bot({ llm: { isEnabled: () => true, parseMessage: jest.fn(), transcribe: jest.fn() } });
    for (let i = 0; i < 4; i += 1) {
      const [spec] = await b.tap(`sport:${S}`);
      expect(spec.body).toContain('Coming up first');
    }
    expect(b.llm.parseMessage).not.toHaveBeenCalled();
  });

  test('a message Twilio delivers twice is answered once', async () => {
    const b = bot();
    expect(await b.say({ text: 'hi', messageSid: 'SMdup1' })).toHaveLength(1);
    expect(await b.say({ text: 'hi', messageSid: 'SMdup1' })).toHaveLength(0);
  });

  test('the typing indicator is started for the message and never waited for', async () => {
    const sendTyping = jest.fn(() => new Promise(() => {})); // never resolves
    const b = bot({ sendTyping });
    const specs = await b.say({ text: 'hi', messageSid: 'SMtyping1' });
    expect(sendTyping).toHaveBeenCalledWith('SMtyping1');
    expect(specs).toHaveLength(1);
  });

  test('if sending fails the person still gets a plain apology attempt', async () => {
    const calls = [];
    const sender = {
      sendAll: jest.fn(async (specs) => {
        calls.push(specs);
        if (calls.length === 1) throw new Error('twilio down');
      }),
    };
    await bot({ sender }).say('hi');
    expect(calls).toHaveLength(2);
    expect(calls[1][0].body).toContain('something went wrong');
  });

  test('state is stored under a hash of the number, never the number itself', async () => {
    const b = bot();
    await b.tap(`sport:${S}`);
    const doc = await getDB().collection(COLLECTION).findOne({ _id: `engine:${keyFor(b.phone)}` });
    expect(doc).not.toBeNull();
    expect(JSON.stringify(doc)).not.toContain(b.phone.replace(/\D/g, ''));
    expect(doc._expireAt).toBeInstanceOf(Date);
  });

  test('two people do not share a conversation', async () => {
    const a = bot();
    const c = bot();
    await a.tap(`sport:${S}`);
    const [spec] = await c.say('more'); // c has no search, so "more" is not a continuation of a's
    expect(spec.kind).toBe('list');
  });
});
