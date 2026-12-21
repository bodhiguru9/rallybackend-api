/**
 * WhatsApp bot, phase 1: the pieces that need no database (templates, sender, typing indicator,
 * media download, geography, formatting, intent parsing).
 */
const geo = require('../../src/services/whatsappBot/geo');
const format = require('../../src/services/whatsappBot/format');
const templates = require('../../src/services/whatsappBot/templates');
const { createSender } = require('../../src/services/whatsappBot/sender');
const typing = require('../../src/services/whatsappBot/typing');
const media = require('../../src/services/whatsappBot/media');
const intent = require('../../src/services/whatsappBot/intent');
const dt = require('../../src/services/whatsappBot/dubaiTime');

// Fri 18 Dec 2026, 14:00 Dubai (10:00 UTC)
const NOW = new Date('2026-12-18T10:00:00Z');
const SPORTS = [
  { key: 'badminton', name: 'Badminton', count: 24 },
  { key: 'football', name: 'Football', count: 15 },
  { key: 'padel', name: 'Padel', count: 12 },
  { key: '5-a-side football', name: '5-A-Side Football', count: 3 },
];

describe('geo', () => {
  test('validCoord accepts real pairs and rejects the app placeholder and junk', () => {
    expect(geo.validCoord(25.2, 55.27)).toEqual({ lat: 25.2, lng: 55.27 });
    expect(geo.validCoord('25.2', '55.27')).toEqual({ lat: 25.2, lng: 55.27 });
    expect(geo.validCoord(0, 0)).toBeNull();
    expect(geo.validCoord(95, 10)).toBeNull();
    expect(geo.validCoord(10, 200)).toBeNull();
    expect(geo.validCoord(undefined, 5)).toBeNull();
    expect(geo.validCoord('', '')).toBeNull();
    expect(geo.validCoord(NaN, 5)).toBeNull();
  });

  test('haversine and formatting', () => {
    const burj = { lat: 25.1972, lng: 55.2744 };
    const mall = { lat: 25.1985, lng: 55.2796 };
    const km = geo.haversineKm(burj, mall);
    expect(km).toBeGreaterThan(0.4);
    expect(km).toBeLessThan(0.8);
    expect(geo.formatKm(0.84)).toBe('0.8 km');
    expect(geo.formatKm(3.46)).toBe('3.5 km');
    expect(geo.formatKm(12.4)).toBe('12 km');
  });
});

describe('format', () => {
  const at = (iso) => new Date(iso);

  test('shortWhen says Today / Tomorrow / weekday / full date in Dubai time', () => {
    expect(format.shortWhen(at('2026-12-18T15:00:00Z'), NOW)).toBe('Today 7 PM');
    expect(format.shortWhen(at('2026-12-19T16:00:00Z'), NOW)).toBe('Tomorrow 8 PM');
    expect(format.shortWhen(at('2026-12-20T06:00:00Z'), NOW)).toBe('Sun 10 AM');
    expect(format.shortWhen(at('2026-12-25T15:30:00Z'), NOW)).toBe('Fri 25 Dec 7:30 PM');
  });

  test('eventLine: name, short place, distance, price, spots, link on its own line', () => {
    const line = format.eventLine(
      {
        name: 'Badminton 4 All', startsAt: at('2026-12-18T15:00:00Z'), location: 'Al Barsha 1, Dubai, UAE',
        km: 0.84, price: 40, spotsLeft: 4, full: false, url: 'https://backend2.rallysports.ae/event/E1',
      },
      NOW
    );
    expect(line).toBe('*Today 7 PM* · Badminton 4 All\nAl Barsha 1 · 0.8 km · AED 40 · 4 spots\nhttps://backend2.rallysports.ae/event/E1');
    const free = format.eventLine({ name: 'X', startsAt: at('2026-12-18T15:00:00Z'), price: 0, spotsLeft: 1, full: false, url: null }, NOW);
    expect(free).toContain('Free · 1 spot');
    expect(format.eventLine({ name: 'X', startsAt: at('2026-12-18T15:00:00Z'), price: 5, full: true }, NOW)).toContain('Full');
  });

  test('eventsBody keeps WhatsApp body limits by dropping whole events, never cutting one in half', () => {
    const events = Array.from({ length: 5 }, (_, i) => ({
      name: `Event ${i} ${'x'.repeat(30)}`, startsAt: at('2026-12-18T15:00:00Z'), location: 'y'.repeat(80), price: 10,
      spotsLeft: 2, full: false, url: `https://backend2.rallysports.ae/event/${'z'.repeat(150)}${i}`,
    }));
    const { body, shown } = format.eventsBody({ header: '*Header*', events, now: NOW, footer: 'Footer' });
    expect(body.length).toBeLessThanOrEqual(1000);
    expect(shown).toBeLessThan(5);
    expect(shown).toBeGreaterThanOrEqual(1);
    expect(body.endsWith('Footer')).toBe(true);
  });

  test('splitText stays under the Twilio limit', () => {
    const parts = format.splitText(Array.from({ length: 40 }, (_, i) => `Line ${i} ${'x'.repeat(90)}`).join('\n'));
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p) => expect(p.length).toBeLessThanOrEqual(1500));
  });
});

describe('templates', () => {
  test('13 templates: lists of 1-10 items and quick replies of 1-3 buttons', () => {
    const defs = templates.allTemplateDefs();
    expect(defs).toHaveLength(13);
    expect(new Set(defs.map((d) => d.friendly_name)).size).toBe(13);
    expect(defs.map((d) => d.friendly_name)).toContain('rally_wa_v1_list_10');
    expect(defs.map((d) => d.friendly_name)).toContain('rally_wa_v1_qr_3');
  });

  test('every {{n}} placeholder has a sample variable and nothing is left unused', () => {
    for (const def of templates.allTemplateDefs()) {
      const used = new Set([...JSON.stringify(def.types).matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1]));
      expect([...used].sort()).toEqual(Object.keys(def.variables).sort());
      expect(def.types['twilio/text']).toBeDefined();
    }
  });

  test('a list of 3 renders its title, description and id into the right variables', () => {
    const spec = {
      kind: 'list', body: 'Pick one', button: 'Choose',
      items: [
        { title: 'Badminton', description: '24 sessions', id: 'sport:badminton' },
        { title: 'Football', description: '15 sessions', id: 'sport:football' },
        { title: 'Padel', description: '12 sessions', id: 'sport:padel' },
      ],
    };
    const r = templates.renderWithTemplate(spec, { rally_wa_v1_list_3: 'HX3' });
    expect(r.contentSid).toBe('HX3');
    expect(JSON.parse(r.contentVariables)).toEqual({
      1: 'Pick one', 2: 'Choose',
      3: 'Badminton', 4: '24 sessions', 5: 'sport:badminton',
      6: 'Football', 7: '15 sessions', 8: 'sport:football',
      9: 'Padel', 10: '12 sessions', 11: 'sport:padel',
    });
    expect(templates.renderWithTemplate(spec, {})).toBeNull();
  });

  test('buttons render, and limits are enforced by cutting, not rejecting', () => {
    const spec = {
      kind: 'buttons', body: 'b'.repeat(2000),
      buttons: [
        { title: 'A very long button title indeed', id: 'one' },
        { title: 'Two', id: 'two' }, { title: 'Three', id: 'three' }, { title: 'Four', id: 'four' },
      ],
    };
    const r = templates.renderWithTemplate(spec, { rally_wa_v1_qr_3: 'HXQ' });
    const vars = JSON.parse(r.contentVariables);
    expect(vars[1].length).toBeLessThanOrEqual(1024);
    expect(vars[2].length).toBeLessThanOrEqual(20);
    expect(Object.keys(vars)).toHaveLength(1 + 3 * 2); // body + 3 buttons: a fourth is dropped
    const list = templates.normalizeSpec({
      kind: 'list', body: 'x', items: Array.from({ length: 12 }, (_, i) => ({ title: 't'.repeat(40), description: 'd'.repeat(100), id: `i${i}` })),
    });
    expect(list.items).toHaveLength(10);
    expect(list.items[0].title.length).toBeLessThanOrEqual(24);
    expect(list.items[0].description.length).toBeLessThanOrEqual(72);
  });

  test('plain-text fallback mentions every option', () => {
    expect(templates.toPlainText({ kind: 'buttons', body: 'Hi', buttons: [{ title: 'A', id: 'a' }, { title: 'B', id: 'b' }] })).toBe('Hi\n\nReply with: *A* · *B*');
    const t = templates.toPlainText({ kind: 'list', body: 'Pick', items: [{ title: 'Padel', description: '12 sessions', id: 'x' }] });
    expect(t).toContain('• *Padel* · 12 sessions');
  });

  test('WHATSAPP_TEMPLATES must be valid JSON object, otherwise there are no templates', () => {
    expect(templates.loadTemplateSids('{"a":"HX1"}')).toEqual({ a: 'HX1' });
    expect(templates.loadTemplateSids('nope')).toEqual({});
    expect(templates.loadTemplateSids('[1]')).toEqual({});
    expect(templates.loadTemplateSids(undefined)).toEqual({});
  });
});

describe('sender', () => {
  beforeEach(() => {
    require('../../src/services/whatsappBot/sender').resetWarning();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const spec = { kind: 'buttons', body: 'Hi', buttons: [{ title: 'A', id: 'a' }] };
  const SIDS = { rally_wa_v1_qr_1: 'HXQ1' };

  test('interactive replies go out as a content template from the number that was messaged', async () => {
    const create = jest.fn().mockResolvedValue({});
    await createSender({ client: { messages: { create } }, from: 'whatsapp:+1', to: 'whatsapp:+2', sids: SIDS }).send(spec);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ from: 'whatsapp:+1', to: 'whatsapp:+2', contentSid: 'HXQ1' });
  });

  test('no template configured: plain text, so nobody is left without an answer', async () => {
    const create = jest.fn().mockResolvedValue({});
    await createSender({ client: { messages: { create } }, from: 'a', to: 'b', sids: {} }).send(spec);
    expect(create).toHaveBeenCalledWith({ from: 'a', to: 'b', body: 'Hi\n\nReply with: *A*' });
  });

  test('a rejected template send falls back to plain text', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const create = jest.fn().mockRejectedValueOnce(Object.assign(new Error('bad'), { code: 63016 })).mockResolvedValue({});
    await createSender({ client: { messages: { create } }, from: 'a', to: 'b', sids: SIDS }).send(spec);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].body).toContain('Hi');
    console.warn.mockRestore();
  });

  test('sendAll keeps the order', async () => {
    const order = [];
    const create = jest.fn(async (m) => { order.push(m.body); });
    await createSender({ client: { messages: { create } }, from: 'a', to: 'b', sids: {} }).sendAll([
      { kind: 'text', body: 'one' }, { kind: 'text', body: 'two' },
    ]);
    expect(order).toEqual(['one', 'two']);
  });
});

describe('typing indicator', () => {
  const env = { TWILIO_API_KEY: 'SKabc', TWILIO_API_SECRET: 'sec', TWILIO_ACCOUNT_SID: 'ACx', TWILIO_AUTH_TOKEN: 'tok' };
  beforeEach(() => typing.resetWarning());

  test('posts the documented JSON with the API key as basic auth', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true });
    expect(await typing.sendTyping('SM123', { fetchImpl, env })).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://messaging.twilio.com/v3/Indicators/Typing.json');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ channel: 'WHATSAPP', messageId: 'SM123' });
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('SKabc:sec').toString('base64')}`);
  });

  test('falls back to the account SID and auth token', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true });
    await typing.sendTyping('SM1', { fetchImpl, env: { TWILIO_ACCOUNT_SID: 'ACx', TWILIO_AUTH_TOKEN: 'tok' } });
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from('ACx:tok').toString('base64')}`);
  });

  test('never throws, never blocks: no sid, no credentials, switched off, refused, network error', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = jest.fn();
    expect(await typing.sendTyping(undefined, { fetchImpl, env })).toBe(false);
    expect(await typing.sendTyping('SM1', { fetchImpl, env: {} })).toBe(false);
    expect(await typing.sendTyping('SM1', { fetchImpl, env: { ...env, WHATSAPP_TYPING: 'off' } })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await typing.sendTyping('SM1', { fetchImpl: jest.fn().mockResolvedValue({ ok: false, status: 401 }), env })).toBe(false);
    expect(await typing.sendTyping('SM1', { fetchImpl: jest.fn().mockRejectedValue(new Error('down')), env })).toBe(false);
    expect(console.warn).toHaveBeenCalledTimes(1); // the refusal is logged once, not on every message
    console.warn.mockRestore();
  });
});

describe('media download', () => {
  const env = { TWILIO_ACCOUNT_SID: 'ACx', TWILIO_AUTH_TOKEN: 'tok' };
  const res = (bytes, headers = {}) => ({
    ok: true,
    headers: { get: (k) => headers[k.toLowerCase()] },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });

  test('only Twilio https URLs are fetched', async () => {
    const fetchImpl = jest.fn();
    for (const url of ['http://api.twilio.com/x', 'https://evil.example.com/x', 'https://twilio.com.evil.com/x', 'not a url']) {
      await expect(media.downloadMedia(url, { fetchImpl, env })).rejects.toThrow();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('sends basic auth and returns the bytes', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(res(Buffer.from('abc')));
    const buf = await media.downloadMedia('https://api.twilio.com/2010-04-01/Accounts/ACx/Messages/MM1/Media/ME1', { fetchImpl, env });
    expect(buf.toString()).toBe('abc');
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from('ACx:tok').toString('base64')}`);
  });

  test('refuses oversized and failed downloads', async () => {
    await expect(
      media.downloadMedia('https://api.twilio.com/m', { env, fetchImpl: jest.fn().mockResolvedValue(res(Buffer.from('a'), { 'content-length': String(media.MAX_BYTES + 1) })) })
    ).rejects.toThrow(/too large/);
    await expect(
      media.downloadMedia('https://api.twilio.com/m', { env, fetchImpl: jest.fn().mockResolvedValue({ ok: false, status: 401 }) })
    ).rejects.toThrow(/401/);
  });
});

describe('intent: payloads and offered options', () => {
  test('parsePayload accepts only our ids', () => {
    expect(intent.parsePayload('sport:badminton')).toEqual({ kind: 'sport', args: ['badminton'] });
    expect(intent.parsePayload('org:badminton|Badminton 4 All')).toEqual({ kind: 'org', args: ['badminton', 'Badminton 4 All'] });
    expect(intent.parsePayload('more')).toEqual({ kind: 'more', args: [] });
    expect(intent.parsePayload('near:')).toEqual({ kind: 'near', args: [''] });
    expect(intent.parsePayload('hello there')).toBeNull();
    expect(intent.parsePayload('evil:thing')).toBeNull();
    expect(intent.parsePayload(undefined)).toBeNull();
  });

  test('idPart strips the separators ids are built from', () => {
    expect(intent.idPart('Team A | B: the best')).toBe('Team A B the best');
  });

  test('matchOffered resolves a title the user "tapped" when no id came back', () => {
    const offered = [{ id: 'org:b|Smash Club', title: 'Smash Club' }, { id: 'org:b|Shuttle Squad Dubai Marina', title: 'Shuttle Squad Dubai Ma…' }];
    expect(intent.matchOffered('smash club', offered)).toBe('org:b|Smash Club');
    expect(intent.matchOffered('Shuttle Squad Dubai Ma…', offered)).toBe('org:b|Shuttle Squad Dubai Marina');
    expect(intent.matchOffered('football tonight', offered)).toBeNull();
    // A request that merely starts with an offered title is a new request, not a tap on it
    expect(intent.matchOffered('smash club near me', offered)).toBeNull();
    expect(intent.matchOffered('', offered)).toBeNull();
  });

  test('quickIntent', () => {
    expect(intent.quickIntent('Hi')).toBe('greeting');
    expect(intent.quickIntent('hello!')).toBe('greeting');
    expect(intent.quickIntent('more')).toBe('more');
    expect(intent.quickIntent('forget my location')).toBe('forget');
    expect(intent.quickIntent('By organiser')).toBe('organisers');
    expect(intent.quickIntent('badminton tonight')).toBeNull();
  });
});

describe('intent: rule-based parsing', () => {
  const parse = (t) => intent.ruleParse(t, { sports: SPORTS, now: NOW });

  test('sport, day and time of day', () => {
    const p = parse('badminton tonight');
    expect(p.sportKey).toBe('badminton');
    expect(p.range.label).toBe('Today');
    expect(p.band).toBe('night');
    expect(parse('badminton this evening').band).toBe('evening');
    expect(parse('badminton tomorrow night').band).toBe('night');
    expect(parse('Football').sportKey).toBe('football');
    expect(parse('padel games tomorrow morning')).toMatchObject({ sportKey: 'padel', band: 'morning' });
    expect(parse('soccer').sportKey).toBe('football');
    expect(parse('5 a side football').sportKey).toBe('5-a-side football');
  });

  test('area and "after 7" (7 means 7 PM)', () => {
    const p = parse('badminton near al barsha after 7');
    expect(p).toMatchObject({ sportKey: 'badminton', area: 'al barsha', afterHour: 19 });
    expect(parse('padel after 9am').afterHour).toBe(9);
    expect(parse('padel after 12').afterHour).toBe(12);
    expect(parse('padel in the evening').area).toBeUndefined();
  });

  test('price words', () => {
    expect(parse('football under 50').price).toEqual({ lte: 50 });
    expect(parse('free football').price).toEqual({ lte: 0 });
    expect(parse('football over AED 60').price).toEqual({ gte: 60 });
  });

  test('"near me" is not an area', () => {
    const p = parse('anything close to my house');
    expect(p.nearMe).toBe(true);
    expect(p.area).toBeUndefined();
    expect(parse('badminton near me').nearMe).toBe(true);
  });

  test('nothing recognised', () => {
    expect(parse('what is the weather like').found).toBe(false);
  });

  test('rulesAreEnough: short, fully covered messages skip OpenAI', () => {
    const enough = (t, ctx = false) => intent.rulesAreEnough(t, parse(t), ctx);
    expect(enough('football')).toBe(true);
    expect(enough('badminton tonight')).toBe(true);
    expect(enough('tonight', true)).toBe(true);
    expect(enough('tonight', false)).toBe(true); // a search needs no sport
    expect(enough('all events')).toBe(true);
    expect(enough('what is the weather like')).toBe(false);
    expect(enough('badminton near al barsha after 7')).toBe(false);
    expect(enough('anything close to my house')).toBe(false);
  });

  test('areaTerms expands abbreviations', () => {
    expect(intent.areaTerms('JLT')).toEqual(expect.arrayContaining(['JLT', 'Jumeirah Lakes Towers']));
    expect(intent.areaTerms('some place')).toEqual(['some place']);
  });
});

describe('typed dates and times without a sport', () => {
  const parse = (t) => intent.ruleParse(t, { sports: SPORTS, now: NOW });

  test('a bare day of the month means the next time it comes round', () => {
    expect(parse('all events on 25th').range.label).toBe('Fri 25 Dec');
    expect(parse('events on the 31st').range.label).toBe('Thu 31 Dec');
    expect(parse('anything on the 18th').range.label).toBe('Fri 18 Dec');
    expect(parse('events on the 5').range.label).toBe('Tue 5 Jan'); // the 5th of December has passed
  });

  test('an hour is not mistaken for a date', () => {
    expect(parse('football on 7pm').range).toBeUndefined();
    expect(parse('football on 7 pm').range).toBeUndefined();
    expect(parse('football after 5 pm').range).toBeUndefined();
  });

  test('asking for events with no sport is a search', () => {
    const p = parse('all events on 25th');
    expect(p.sportKey).toBeUndefined();
    expect(p.everything).toBe(true);
    expect(p.found).toBe(true);
    expect(parse("what's on tomorrow").everything).toBe(true);
    expect(parse('football tomorrow').everything).toBeUndefined();
  });

  test('a fresh no-sport search drops the old sport, a follow-up keeps it', () => {
    const last = intent.mergeFilters(null, { sportKey: 'football', sportName: 'Football', found: true }, { refine: false, now: NOW });
    const fresh = intent.mergeFilters(last, { everything: true, found: true }, { refine: false, now: NOW });
    expect(fresh.sportKey).toBeNull();
    const followUp = intent.mergeFilters(last, { range: dt.tomorrowRange(NOW), found: true }, { refine: true, now: NOW });
    expect(followUp.sportKey).toBe('football');
  });

  test('time bands: evening is 12 PM on, night is 6 PM through the small hours, morning is before 12', () => {
    const at = (hour) => new Date(Date.UTC(2026, 11, 20, hour - 4)); // Dubai hour
    expect(dt.inTimeBand(at(9), 'morning')).toBe(true);
    expect(dt.inTimeBand(at(13), 'evening')).toBe(true);
    expect(dt.inTimeBand(at(13), 'night')).toBe(false);
    expect(dt.inTimeBand(at(20), 'evening')).toBe(true);
    expect(dt.inTimeBand(at(20), 'night')).toBe(true);
    expect(dt.inTimeBand(at(2), 'night')).toBe(true);
    expect(dt.inTimeBand(at(9), 'night')).toBe(false);
    expect(dt.inTimeBand(at(9), 'any')).toBe(true);
  });

  test('the default window is 30 days', () => {
    const r = dt.defaultRange(NOW);
    expect(r.label).toBe('Next 30 days');
    expect(Math.round((r.end - r.start) / dt.DAY_MS)).toBe(30);
  });
});

describe('intent: model output and merging', () => {
  const model = (over) => ({
    intent: 'search', sport: 'Badminton', date_from: null, date_to: null, time_of_day: null, after_hour: null,
    min_price: null, max_price: null, area: null, near_me: false, organiser: null, refine: false, ...over,
  });

  test('fromModel validates every field', () => {
    const m = intent.fromModel(
      model({ sport: 'padel', date_from: '2026-12-19', date_to: '2026-12-20', time_of_day: 'evening', after_hour: 19, max_price: 50, area: 'JLT' }),
      { sports: SPORTS, now: NOW }
    );
    expect(m.parsed).toMatchObject({ sportKey: 'padel', band: 'evening', afterHour: 19, price: { lte: 50 }, area: 'JLT' });
    expect(m.parsed.range.start.toISOString()).toBe('2026-12-18T20:00:00.000Z');
    expect(m.parsed.range.end.toISOString()).toBe('2026-12-20T20:00:00.000Z');

    const bad = intent.fromModel(model({ sport: null, date_from: '31/02', after_hour: 99, max_price: -4, time_of_day: 'noon' }), { sports: SPORTS, now: NOW });
    // Nothing usable was in it, so it is just "show me what is on", not a made-up date, hour or price
    expect(bad.parsed).toEqual({ found: true, everything: true });
  });

  test('a sport Rally does not have is flagged, not guessed', () => {
    const m = intent.fromModel(model({ sport: 'curling' }), { sports: SPORTS, now: NOW });
    expect(m.parsed.unknownSport).toBe('curling');
    expect(m.parsed.sportKey).toBeUndefined();
  });

  test('mergeFilters: the sport carries over, other filters only on refinement', () => {
    const last = intent.mergeFilters(null, { sportKey: 'football', sportName: 'Football', area: 'jlt', found: true }, { refine: false, now: NOW });
    expect(last.range.label).toBe('Next 30 days');
    const tonight = intent.mergeFilters(last, { range: dt.todayRange(NOW), band: 'evening', found: true }, { refine: true, now: NOW });
    expect(tonight).toMatchObject({ sportKey: 'football', band: 'evening', area: 'jlt' });
    const other = intent.mergeFilters(last, { sportKey: 'padel', sportName: 'Padel', found: true }, { refine: true, now: NOW });
    expect(other).toMatchObject({ sportKey: 'padel', area: null });
  });

  test('describeFilters / plainDescription read like the PDF', () => {
    const f = (over) => intent.mergeFilters(null, { found: true, ...over }, { refine: false, now: NOW });
    expect(intent.describeFilters(f({ sportKey: 'badminton', sportName: 'Badminton' }))).toBe('Badminton · next 30 days');
    expect(intent.describeFilters(f({ sportKey: 'badminton', sportName: 'Badminton', area: 'al barsha', afterHour: 19 }))).toBe('Badminton · near Al Barsha · after 7 PM');
    expect(intent.describeFilters(f({ sportKey: 'football', sportName: 'Football', range: dt.todayRange(NOW), band: 'night' }))).toBe('Football · Tonight');
    expect(intent.plainDescription(f({ sportKey: 'football', sportName: 'Football', range: dt.todayRange(NOW), band: 'night' }))).toBe('football tonight');
    expect(intent.plainDescription(f({ sportKey: 'padel', sportName: 'Padel', range: dt.tomorrowRange(NOW), price: { lte: 50 } }))).toBe('padel tomorrow under AED 50');
  });
});

describe('event coordinates sent by the app', () => {
  const { processEventData, formatEventResponse } = require('../../src/utils/eventFields');
  const Event = require('../../src/models/Event');
  const base = { eventName: 'x', eventLocation: 'Al Barsha', eventDateTime: '2026-12-25T15:00:00Z' };

  test('valid coordinates (multipart strings) and a place id are kept, with the time they were saved', () => {
    const data = processEventData({ ...base, eventLatitude: '25.1127', eventLongitude: '55.2', eventPlaceId: 'ChIJabcdefghijk123' });
    expect(data).toMatchObject({ eventLatitude: 25.1127, eventLongitude: 55.2, eventPlaceId: 'ChIJabcdefghijk123' });
    expect(data.eventCoordinatesUpdatedAt).toBeInstanceOf(Date);
    const event = new Event(data);
    expect(event).toMatchObject({ eventLatitude: 25.1127, eventLongitude: 55.2, eventPlaceId: 'ChIJabcdefghijk123' });
    expect(formatEventResponse(event)).toMatchObject({ eventLatitude: 25.1127, eventLongitude: 55.2, eventPlaceId: 'ChIJabcdefghijk123' });
  });

  test('absent, placeholder (0,0), out-of-range and half-sent coordinates are ignored, not stored as null', () => {
    for (const body of [
      base,
      { ...base, eventLatitude: '0', eventLongitude: '0' },
      { ...base, eventLatitude: '95', eventLongitude: '10' },
      { ...base, eventLatitude: '25.1' },
      { ...base, eventLatitude: 'abc', eventLongitude: '55' },
      { ...base, eventLatitude: '', eventLongitude: '' },
    ]) {
      const data = processEventData(body);
      expect('eventLatitude' in data).toBe(false);
      expect('eventLatitude' in new Event(data)).toBe(false);
    }
    expect(formatEventResponse(new Event(processEventData(base)))).toMatchObject({ eventLatitude: null, eventLongitude: null, eventPlaceId: null });
  });

  test('a junk place id is dropped but the coordinates stay', () => {
    const data = processEventData({ ...base, eventLatitude: '25.1', eventLongitude: '55.2', eventPlaceId: '<script>' });
    expect(data.eventLatitude).toBe(25.1);
    expect('eventPlaceId' in data).toBe(false);
  });
});

describe('OpenAI calls, through the real SDK with the network stubbed', () => {
  const OpenAI = require('openai');
  const llm = require('../../src/services/whatsappBot/llm');

  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const completion = (content) => ({ id: 'c1', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
  const FILTERS = {
    intent: 'search', sport: 'Badminton', date_from: null, date_to: null, time_of_day: 'evening', after_hour: 19,
    min_price: null, max_price: null, area: 'Al Barsha', near_me: false, organiser: null, refine: false,
  };
  const useFetch = (fetchStub) => llm.setClient(new OpenAI({ apiKey: 'sk-test', fetch: fetchStub, maxRetries: 0 }));

  beforeEach(() => {
    llm.resetForTests();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    llm.setClient(null);
    jest.restoreAllMocks();
  });

  test('parseMessage sends a strict json_schema request with the configured model and low reasoning effort', async () => {
    const fetchStub = jest.fn(async () => json(200, completion(JSON.stringify(FILTERS))));
    useFetch(fetchStub);
    const result = await llm.parseMessage({ text: 'badminton near al barsha after 7', now: NOW, sports: ['Badminton', 'Padel'], last: null });
    expect(result).toEqual(FILTERS);

    const [url, init] = fetchStub.mock.calls[0];
    expect(String(url)).toBe('https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(init.body);
    expect(body.model).toBe('gpt-6-luna');
    expect(body.reasoning_effort).toBe('none');
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema).toMatchObject({ name: 'rally_query', strict: true });
    expect(body.response_format.json_schema.schema.additionalProperties).toBe(false);
    expect(body.messages[0].content).toContain('Available sports: Badminton, Padel');
    expect(body.messages[0].content).toContain('Fri 18 Dec = 2026-12-18 (today)');
    expect(body.messages[1]).toEqual({ role: 'user', content: 'badminton near al barsha after 7' });
    // strict mode: every property listed as required
    const schema = body.response_format.json_schema.schema;
    expect(schema.required.sort()).toEqual(Object.keys(schema.properties).sort());
  });

  test('a model that refuses reasoning_effort is retried without it, once, and remembered', async () => {
    const fetchStub = jest
      .fn()
      .mockResolvedValueOnce(json(400, { error: { message: 'Unsupported parameter: \'reasoning_effort\' is not supported with this model.', type: 'invalid_request_error' } }))
      .mockImplementation(async () => json(200, completion(JSON.stringify(FILTERS))));
    useFetch(fetchStub);
    expect(await llm.parseMessage({ text: 'x', now: NOW, sports: [], last: null })).toEqual(FILTERS);
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchStub.mock.calls[1][1].body).reasoning_effort).toBeUndefined();
    await llm.parseMessage({ text: 'y', now: NOW, sports: [], last: null });
    expect(fetchStub).toHaveBeenCalledTimes(3); // not retried again
    expect(JSON.parse(fetchStub.mock.calls[2][1].body).reasoning_effort).toBeUndefined();
  });

  test('parseMessage fails soft: network error, refusal, bad JSON, bad key', async () => {
    useFetch(jest.fn().mockRejectedValue(new Error('offline')));
    expect(await llm.parseMessage({ text: 'x', now: NOW, sports: [], last: null })).toBeNull();
    useFetch(jest.fn(async () => json(200, { id: 'c', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: null, refusal: 'no' } }] })));
    expect(await llm.parseMessage({ text: 'x', now: NOW, sports: [], last: null })).toBeNull();
    useFetch(jest.fn(async () => json(200, completion('not json'))));
    expect(await llm.parseMessage({ text: 'x', now: NOW, sports: [], last: null })).toBeNull();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    useFetch(jest.fn(async () => json(401, { error: { message: 'bad key', type: 'invalid_request_error' } })));
    expect(await llm.parseMessage({ text: 'x', now: NOW, sports: [], last: null })).toBeNull();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OPENAI_API_KEY'));
  });

  test('transcribe uploads the audio as a file to /audio/transcriptions with the model', async () => {
    const fetchStub = jest.fn(async () => json(200, { text: ' badminton tonight ' }));
    useFetch(fetchStub);
    expect(typeof OpenAI.toFile).toBe('function');
    const text = await llm.transcribe({ buffer: Buffer.from('OggS-fake-audio'), mime: 'audio/ogg; codecs=opus' });
    expect(text).toBe('badminton tonight');
    // (the SDK first makes a throwaway request to see whether fetch can send forms)
    const [url, init] = fetchStub.mock.calls.find(([u]) => String(u).includes('audio/transcriptions'));
    expect(String(url)).toBe('https://api.openai.com/v1/audio/transcriptions');
    const form = init.body;
    expect(form.get('model')).toBe('gpt-transcribe');
    const file = form.get('file');
    expect(file.name).toBe('voice.ogg');
    expect(file.type).toBe('audio/ogg');
  });
});

describe('template lookup', () => {
  const store = require('../../src/services/whatsappBot/templateStore');
  const env = { TWILIO_ACCOUNT_SID: 'ACx', TWILIO_AUTH_TOKEN: 'tok', NODE_ENV: 'production' };
  const page = (contents, next = null) => ({ ok: true, json: async () => ({ contents, meta: { next_page_url: next } }) });

  beforeEach(() => {
    store.resetTemplateCache();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test('WHATSAPP_TEMPLATES wins and needs no network, with or without surrounding quotes', async () => {
    const fetchImpl = jest.fn();
    const sids = { rally_wa_v1_qr_1: 'HX1' };
    expect(await store.getTemplateSids({ env: { ...env, WHATSAPP_TEMPLATES: JSON.stringify(sids) }, fetchImpl })).toEqual(sids);
    expect(await store.getTemplateSids({ env: { ...env, WHATSAPP_TEMPLATES: `'${JSON.stringify(sids)}'` }, fetchImpl })).toEqual(sids);
    expect(await store.getTemplateSids({ env: { ...env, WHATSAPP_TEMPLATES: `"${JSON.stringify(sids)}"` }, fetchImpl })).toEqual(sids);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('otherwise our templates are looked up by name, across pages, and cached', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(page([{ friendly_name: 'rally_wa_v1_list_1', sid: 'HXa' }, { friendly_name: 'someone_elses', sid: 'HXz' }], 'https://content.twilio.com/v1/Content?Page=1'))
      .mockResolvedValueOnce(page([{ friendly_name: 'rally_wa_v1_qr_2', sid: 'HXb' }]));
    const sids = await store.getTemplateSids({ env, fetchImpl, now: 1000 });
    expect(sids).toEqual({ rally_wa_v1_list_1: 'HXa', rally_wa_v1_qr_2: 'HXb' });
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from('ACx:tok').toString('base64')}`);
    await store.getTemplateSids({ env, fetchImpl, now: 2000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2); // second call served from memory
  });

  test('a failed lookup means plain text for a minute, then another try', async () => {
    const fetchImpl = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(page([{ friendly_name: 'rally_wa_v1_qr_1', sid: 'HXq' }]));
    expect(await store.getTemplateSids({ env, fetchImpl, now: 0 })).toEqual({});
    expect(await store.getTemplateSids({ env, fetchImpl, now: 30 * 1000 })).toEqual({});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await store.getTemplateSids({ env, fetchImpl, now: 61 * 1000 })).toEqual({ rally_wa_v1_qr_1: 'HXq' });
  });

  test('sender: no templates anywhere logs one clear warning, not one per message', async () => {
    const { createSender, resetWarning } = require('../../src/services/whatsappBot/sender');
    resetWarning();
    const create = jest.fn().mockResolvedValue({});
    const sender = createSender({ client: { messages: { create } }, from: 'a', to: 'b', sids: async () => ({}) });
    const spec = { kind: 'buttons', body: 'Hi', buttons: [{ title: 'A', id: 'a' }] };
    await sender.send(spec);
    await sender.send(spec);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn.mock.calls[0][0]).toContain('whatsapp-templates.js');
    expect(create).toHaveBeenCalledTimes(2);
  });
});

describe('a moved venue must not keep its old pin', () => {
  const { coordinatesToClear } = require('../../src/utils/eventFields');
  const stored = { eventLocation: 'Al Barsha 1', eventLatitude: 25.1, eventLongitude: 55.2 };
  const cleared = { eventLatitude: null, eventLongitude: null, eventPlaceId: null, eventCoordinatesUpdatedAt: null };

  test('new location text with no new position clears the stored one', () => {
    expect(coordinatesToClear(stored, { eventLocation: 'JLT' })).toEqual(cleared);
  });
  test('left alone when the text is unchanged, a new position came with it, or nothing was stored', () => {
    expect(coordinatesToClear(stored, { eventLocation: ' Al Barsha 1 ' })).toEqual({});
    expect(coordinatesToClear(stored, { eventLocation: 'JLT', eventLatitude: 25.07 })).toEqual({});
    expect(coordinatesToClear(stored, { eventName: 'renamed' })).toEqual({});
    expect(coordinatesToClear({ eventLocation: 'x' }, { eventLocation: 'JLT' })).toEqual({});
  });
});
