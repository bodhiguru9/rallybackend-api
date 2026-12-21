/**
 * The WhatsApp bot's conversation engine (Phase 1: finding events).
 *
 *   inbound message -> work out what it is -> query events -> build reply specs -> send
 *
 * What it is, cheapest first:
 *   1. a shared location pin
 *   2. a voice note (downloaded and transcribed, then treated as typed text)
 *   3. a tap on a button or list item: carries an id ("sport:padel"), so no OpenAI and no guessing
 *   4. typed text: short messages are read with rules; longer ones with ONE OpenAI call that
 *      returns filters as JSON (llm.parseMessage). Rules are also the fallback if OpenAI fails.
 *
 * Booking is always a link: every event line carries its backend2.rallysports.ae link.
 * Replies are specs (text / buttons / list); sender.js turns them into WhatsApp messages.
 *
 * The person's phone number is only ever used as a SHA-256 hash (state.keyFor); nothing here
 * logs a number or a message body.
 */
const { getDB } = require('../../config/database');
const { keyFor, COLLECTION } = require('./state');
const eventQuery = require('./eventQuery');
const dt = require('./dubaiTime');
const intent = require('./intent');
const geo = require('./geo');
const { eventsBody, truncate, titleCase, shortPlace } = require('./format');
const { withinDailyLimit } = require('./dailyLimit');
const llmDefault = require('./llm');

const PAGE_SIZE = 3;
const CONTEXT_TTL_MS = 24 * 60 * 60 * 1000; // document lifetime; also how long a shared location is kept
const SEARCH_CONTEXT_MS = 6 * 60 * 60 * 1000; // "tonight" after "football" only makes sense for a while
const SPORTS_CACHE_MS = 60 * 1000;

const REPLIES = {
  error: 'Sorry, something went wrong on my side. Please try again in a moment. 🙏',
  dailyLimit: 'We\'ve chatted a lot today! I\'ll be back tomorrow. Meanwhile you can browse all events in the Rally app.',
  nonText: 'I can read text, voice notes and locations. Tell me what you\'d like to play and when 🙂',
  noVoice: 'I can\'t listen to voice notes just yet. Could you type it instead? e.g. _badminton tonight_',
  badVoice: 'Sorry, I couldn\'t make out that voice note. Could you try again or type it?',
  badLocation: 'I couldn\'t read that location. Try sharing it again, or type an area like _JLT_.',
  noEvents: 'There aren\'t any upcoming sessions on Rally right now. Check the app again soon! 🙏',
  shareLocation: 'Tap the + (or the 📎) next to the message box, choose *Location*, then *Send your current location*. 📍',
  askArea: 'Which area? For example _JLT_, _Al Barsha_ or _Marina_.',
  forgotLocation: 'Done, I\'ve forgotten your location.',
};

const debugOn = () => process.env.WHATSAPP_DEBUG === 'on';

// ─── conversation context (MongoDB, keyed by hashed phone) ──────────────────────────────────

const ctxId = (from) => `engine:${keyFor(from)}`;
// last = the search typed refinements build on; paging = exactly what "More sessions" continues
// (the same, unless the search had to be widened); offered = options just sent, to read a tap that comes back as text
const freshCtx = () => ({ last: null, paging: null, offered: [], location: null, awaiting: null, lastSid: null, lastAt: null });

async function loadCtx(from, now) {
  const doc = await getDB().collection(COLLECTION).findOne({ _id: ctxId(from) });
  if (!doc || !doc._expireAt || doc._expireAt <= now || !doc.ctx) return freshCtx();
  const ctx = { ...freshCtx(), ...doc.ctx };
  if (ctx.lastAt && now - new Date(ctx.lastAt) > SEARCH_CONTEXT_MS) {
    ctx.last = null;
    ctx.paging = null;
    ctx.offered = [];
    ctx.awaiting = null;
  }
  if (ctx.location && now - new Date(ctx.location.at) > CONTEXT_TTL_MS) ctx.location = null;
  return ctx;
}

async function saveCtx(from, ctx, now) {
  await getDB()
    .collection(COLLECTION)
    .updateOne(
      { _id: ctxId(from) },
      { $set: { ctx: { ...ctx, lastAt: now }, updatedAt: now, _expireAt: new Date(now.getTime() + CONTEXT_TTL_MS) } },
      { upsert: true }
    );
}

// ─── sports (cached for a minute: it is the heaviest query and the same for everybody) ─────

const caches = { week: null, all: null };
const clearCaches = () => {
  caches.week = null;
  caches.all = null;
};

async function cached(name, now, load) {
  const useCache = process.env.NODE_ENV !== 'test';
  const hit = caches[name];
  if (useCache && hit && now - hit.at < SPORTS_CACHE_MS) return hit.value;
  const value = await load();
  caches[name] = { at: now, value };
  return value;
}

/**
 * The menu: sports with something on in the next 30 days first, then every other sport that has an
 * upcoming event (flagged `later`), so a sport never goes missing just because it is not this week.
 */
const weekSports = (now) =>
  cached('week', now, async () => {
    const [week, all] = await Promise.all([
      eventQuery.getAvailableSports(now, dt.defaultRange(now).end),
      eventQuery.getAvailableSports(now, null),
    ]);
    const thisWeek = new Set(week.map((s) => s.key));
    return [...week, ...all.filter((s) => !thisWeek.has(s.key)).map((s) => ({ ...s, later: true }))];
  });

/** Every sport with an upcoming event, to recognise a sport typed in a message. */
const allSports = (now) => cached('all', now, () => eventQuery.getAvailableSports(now, null));

// ─── reply specs ────────────────────────────────────────────────────────────────────────────

const text = (body) => ({ kind: 'text', body });
const sessionsWord = (n) => (n === 1 ? 'session' : 'sessions');

const offeredOf = (spec) =>
  spec.kind === 'list'
    ? spec.items.map((i) => ({ id: i.id, title: i.title }))
    : spec.kind === 'buttons'
      ? spec.buttons.map((b) => ({ id: b.id, title: b.title }))
      : [];

const MENU_ROWS = 10; // WhatsApp lists hold at most 10 rows

function sportsSpec(sports, intro) {
  const shown = sports.slice(0, MENU_ROWS);
  const extra = sports.slice(MENU_ROWS).map((s) => s.name);
  const lines = [intro, '', `*Sports on Rally right now:* ${sports.map((s) => s.name).join(', ')}.`];
  lines.push(
    extra.length > 0
      ? `Not in the menu? Just type ${extra.length === 1 ? 'it' : 'one'}: ${extra.join(', ')}. Other sports aren't active yet.`
      : "Other sports aren't active yet."
  );
  return {
    kind: 'list',
    body: lines.join('\n'),
    button: 'Choose a sport',
    items: shown.map((s) => ({
      title: s.name,
      description: s.later ? `${s.count} later on` : `${s.count} ${sessionsWord(s.count)}`,
      id: `sport:${intent.idPart(s.key)}`,
    })),
  };
}

const GREETING = 'Hey there! Choose your sport below, or just tell me what you\'re looking for, e.g. _badminton near JLT tonight_.';
const OTHER_SPORT = 'Pick a sport below, or just tell me what you\'re looking for, e.g. _padel tomorrow evening_.';

function isFreshLocation(ctx, now) {
  return !!ctx.location && now - new Date(ctx.location.at) <= CONTEXT_TTL_MS;
}

// ─── searching ──────────────────────────────────────────────────────────────────────────────

function queryOf(f, { now, origin, offset }) {
  return {
    now,
    sportKey: f.sportKey || null,
    range: f.range,
    band: f.band || 'any',
    price: f.price || null,
    afterHour: f.afterHour ?? null,
    // An organiser chosen from a list is matched by id (names are not unique); a typed name by name
    organiserId: f.organiserId || null,
    organiser: f.organiserId ? null : f.organiser || null,
    areaTerms: f.area ? intent.areaTerms(f.area) : null,
    origin,
    offset,
    limit: PAGE_SIZE,
  };
}

/**
 * Search; when nothing matches, widen step by step so the person is never told "no events":
 *   1. any time, up to 30 days ahead   2. drop the area   3. drop the price
 * @returns {Promise<{res, filters, note: string|null}>}  res.total is 0 only if even that finds nothing
 */
async function searchWithRelaxation(filters, { now, origin, offset }) {
  let res = await eventQuery.searchEvents(queryOf(filters, { now, origin, offset }));
  if (res.total > 0 || offset > 0) return { res, filters, note: null };

  const original = plainNote(filters);
  const wide = (f) => ({
    ...f,
    band: 'any',
    afterHour: null,
    range: { start: f.range.start, end: new Date(f.range.start.getTime() + 30 * dt.DAY_MS), label: 'Next 30 days' },
  });
  const steps = [];
  if ((filters.band && filters.band !== 'any') || filters.afterHour != null || filters.range.label !== dt.defaultRange(now).label) {
    steps.push({ apply: wide, note: `No ${original}. Closest games:` });
  }
  if (filters.area) {
    steps.push({
      apply: (f) => ({ ...wide(f), area: null }),
      note: `Nothing near ${titleCase(filters.area)}. Here's ${filters.sportName ? filters.sportName.toLowerCase() : 'what is on'} elsewhere:`,
    });
  }
  if (filters.price) {
    steps.push({ apply: (f) => ({ ...wide(f), area: null, price: null }), note: 'Nothing at that price. Closest games:' });
  }
  for (const step of steps) {
    const relaxed = step.apply(filters);
    res = await eventQuery.searchEvents(queryOf(relaxed, { now, origin, offset: 0 }));
    if (res.total > 0) return { res, filters: relaxed, note: step.note };
  }
  return { res, filters, note: null };
}

const plainNote = (f) => intent.plainDescription(f);

function buttonsFor({ filters, hasMore, offerNearMe }) {
  const key = intent.idPart(filters.sportKey || '');
  const candidates = [];
  if (hasMore) candidates.push({ title: 'More sessions', id: 'more' });
  if (filters.organiserId || filters.organiser) {
    if (filters.sportKey) candidates.push({ title: 'Other organiser', id: `orgs:${key}` });
  } else if (filters.sportKey) {
    candidates.push({ title: 'By organiser', id: `orgs:${key}` });
  }
  if (offerNearMe) candidates.push({ title: 'Near me', id: `near:${key}` });
  candidates.push({ title: 'Other sport', id: 'sports' });
  return candidates.slice(0, 3);
}

const DISTANCE_UNAVAILABLE = 'I can\'t measure distances for these yet, so here are the soonest:';

/**
 * Search and build the reply. Records the search so typed refinements and "More sessions" can continue it.
 * "Near me" is only offered, and a location only asked for, when some matching event has a map position:
 * until the app saves them, asking would be a dead end.
 */
async function showFilters(filters, ctx, now, out, { offset = 0, paging = false } = {}) {
  const hasLocation = isFreshLocation(ctx, now);
  const origin = filters.nearMe && hasLocation ? { lat: ctx.location.lat, lng: ctx.location.lng } : null;
  let distanceUnavailable = false;

  if (filters.nearMe && !hasLocation) {
    const probe = await eventQuery.searchEvents({ ...queryOf(filters, { now, origin: null, offset: 0 }), limit: 1 });
    if (probe.anyCoords) {
      ctx.last = { ...filters, offset: 0 };
      ctx.paging = null;
      ctx.awaiting = 'location';
      const spec = {
        kind: 'buttons',
        body: 'Share your location once and I\'ll show what\'s closest to you. 📍',
        buttons: [
          { title: 'Send location', id: 'locmsg' },
          { title: 'Type my area', id: 'area' },
          { title: 'Anywhere', id: 'anywhere' },
        ],
      };
      out.specs.push(spec);
      ctx.offered = offeredOf(spec);
      return;
    }
    distanceUnavailable = true;
  }

  const result = await searchWithRelaxation(filters, { now, origin, offset });
  const { res, note } = result;
  let used = result.filters;

  if (res.total === 0) {
    const sports = await weekSports(now);
    ctx.last = null;
    ctx.paging = null;
    ctx.awaiting = null;
    out.specs.push(
      sports.length > 0
        ? sportsSpec(sports, `I couldn't find anything for ${plainNote(filters)} right now. Here's what's on:`)
        : text(REPLIES.noEvents)
    );
    return;
  }

  // An organiser picked from a list is known by id; the name comes from their events
  if (used.organiserId && !used.organiser) {
    used = { ...used, organiser: res.events[0]?.organiser || 'This organiser' };
  }

  const nearActive = !!origin;
  let header;
  if (note) header = `*${note}*`;
  else if (offset > 0) header = `*${intent.describeFilters(used)}*\nMore sessions:`;
  else {
    const lead = distanceUnavailable || (nearActive && !res.anyCoords) ? DISTANCE_UNAVAILABLE : 'Coming up first:';
    header = `*${intent.describeFilters(used)}*\n${res.total}${res.capped ? '+' : ''} ${sessionsWord(res.total)}. ${lead}`;
  }
  const onlySport = !used.area && !used.price && !used.organiser && !used.organiserId && !used.nearMe && used.band === 'any' && used.afterHour == null;
  const footer =
    offset === 0 && !note && onlySport && used.sportKey
      ? `Want to narrow it down? Tap below, or just type it, e.g. _${used.sportKey} near Al Barsha after 7_.`
      : '';

  const { body } = eventsBody({ header, events: res.events, now, footer });
  const hasMore = offset + res.events.length < res.total;
  const spec = { kind: 'buttons', body, buttons: buttonsFor({ filters: used, hasMore, offerNearMe: res.anyCoords && !nearActive }) };
  out.specs.push(spec);

  // "More sessions" continues exactly what was shown (widened or not). Typed refinements build on
  // what the person asked for, so a widened search does not replace it. Paging leaves it alone.
  ctx.paging = { ...used, offset };
  if (!paging) ctx.last = { ...filters, organiser: used.organiser ?? filters.organiser, offset: 0 };
  ctx.awaiting = null;
  ctx.offered = offeredOf(spec);
}

/** "More sessions": the next page of the search that was just shown. */
function continueSearch(ctx, now, out) {
  const base = ctx.paging || ctx.last;
  if (!base) return showSports(ctx, now, out, OTHER_SPORT);
  return showFilters({ ...base }, ctx, now, out, { offset: (base.offset || 0) + PAGE_SIZE, paging: true });
}

async function showSports(ctx, now, out, intro) {
  const sports = await weekSports(now);
  if (sports.length === 0) {
    out.specs.push(text(REPLIES.noEvents));
    return;
  }
  const spec = sportsSpec(sports, intro);
  out.specs.push(spec);
  ctx.offered = offeredOf(spec);
  ctx.awaiting = null;
}

async function showOrganisers(sportKey, sportName, ctx, now, out) {
  const range = dt.defaultRange(now);
  const orgs = await eventQuery.getOrganisers({ now, sportKey: sportKey || null, range, limit: 30 });
  if (orgs.length === 0) {
    await showFilters(
      { sportKey: sportKey || null, sportName: sportName || null, range, band: 'any', afterHour: null, price: null, area: null, organiser: null, nearMe: false },
      ctx, now, out
    );
    return;
  }
  const n = orgs.length >= 30 ? '30+' : String(orgs.length);
  const what = sportName ? `${sportName.toLowerCase()} organiser${orgs.length === 1 ? '' : 's'}` : `organiser${orgs.length === 1 ? '' : 's'}`;
  const spec = {
    kind: 'list',
    body: `${n} ${what} ${orgs.length === 1 ? 'has' : 'have'} sessions this week. Who do you want to play with?`,
    button: 'Choose organiser',
    items: orgs.slice(0, 10).map((o) => ({
      title: o.name,
      description: [`${o.count} ${sessionsWord(o.count)}`, shortPlace(o.place)].filter(Boolean).join(' · '),
      id: `org:${intent.idPart(sportKey || '')}|${o.id}`,
    })),
  };
  out.specs.push(spec);
  ctx.offered = offeredOf(spec);
  ctx.awaiting = null;
}

const baseFilters = (now, over = {}) => ({
  sportKey: null,
  sportName: null,
  range: dt.defaultRange(now),
  band: 'any',
  afterHour: null,
  price: null,
  area: null,
  organiser: null,
  organiserId: null,
  nearMe: false,
  ...over,
});

// ─── routing ────────────────────────────────────────────────────────────────────────────────

async function onTap(payload, ctx, now, out) {
  const [a, b] = payload.args;
  switch (payload.kind) {
  case 'sports':
    return showSports(ctx, now, out, OTHER_SPORT);
  case 'sport':
    return showFilters(baseFilters(now, { sportKey: a, sportName: titleCase(a) }), ctx, now, out);
  case 'orgs':
    return showOrganisers(a || ctx.last?.sportKey || null, a ? titleCase(a) : ctx.last?.sportName || null, ctx, now, out);
  case 'org':
    return showFilters(baseFilters(now, { sportKey: a || null, sportName: a ? titleCase(a) : null, organiserId: b || null }), ctx, now, out);
  case 'more':
    return continueSearch(ctx, now, out);
  case 'near': {
    const f = ctx.last || baseFilters(now, a ? { sportKey: a, sportName: titleCase(a) } : {});
    return showFilters({ ...f, nearMe: true }, ctx, now, out);
  }
  case 'locmsg':
    ctx.awaiting = 'location';
    out.specs.push(text(REPLIES.shareLocation));
    return undefined;
  case 'area':
    ctx.awaiting = 'area';
    out.specs.push(text(REPLIES.askArea));
    return undefined;
  case 'anywhere':
    return showFilters({ ...(ctx.last || baseFilters(now)), nearMe: false, area: null }, ctx, now, out);
  default:
    return showSports(ctx, now, out, OTHER_SPORT);
  }
}

async function onLocation(msg, ctx, now, out) {
  const c = geo.validCoord(msg.latitude, msg.longitude);
  if (!c) {
    out.specs.push(text(REPLIES.badLocation));
    return;
  }
  ctx.location = { lat: c.lat, lng: c.lng, label: truncate(msg.label || msg.address || '', 60), at: now };
  if (ctx.last || ctx.awaiting === 'location') {
    await showFilters({ ...(ctx.last || baseFilters(now)), nearMe: true }, ctx, now, out);
  } else {
    await showSports(ctx, now, out, 'Got your location 📍 What would you like to play?');
  }
}

/** Typed (or transcribed) text. */
async function onText(raw, ctx, now, out, deps, { voice = false } = {}) {
  const t = String(raw || '').trim().slice(0, 500);
  const quick = intent.quickIntent(t);

  if (quick === 'greeting') return showSports(ctx, now, out, GREETING);
  if (quick === 'sports') return showSports(ctx, now, out, OTHER_SPORT);
  if (quick === 'more') return continueSearch(ctx, now, out);
  if (quick === 'forget') {
    ctx.location = null;
    out.specs.push(text(REPLIES.forgotLocation));
    return undefined;
  }
  if (quick === 'organisers') {
    return showOrganisers(ctx.last?.sportKey || null, ctx.last?.sportName || null, ctx, now, out);
  }

  // The person was asked for an area and typed one
  if (ctx.awaiting === 'area') {
    const area = t.replace(/^(near|in|at|around)\s+/i, '').slice(0, 40);
    return showFilters({ ...(ctx.last || baseFilters(now)), area, nearMe: false }, ctx, now, out);
  }

  const sports = await allSports(now);
  const rules = intent.ruleParse(t, { sports, now });
  let parsed = rules;
  let refine = !rules.sportKey && !rules.everything;
  let kind = null;

  const prefix = voice ? 'voice+' : '';
  out.path = `${prefix}rules`;
  if (!intent.rulesAreEnough(t, rules) && deps.llm.isEnabled()) {
    // A voice note was already counted when it was transcribed
    if (voice || (await withinDailyLimit(deps.from, now))) {
      const started = Date.now();
      const json = await deps.llm.parseMessage({
        text: t,
        now,
        sports: sports.map((s) => s.name),
        last: ctx.last ? { sport: ctx.last.sportName, when: ctx.last.range?.label, area: ctx.last.area, organiser: ctx.last.organiser } : null,
      });
      out.llmMs = Date.now() - started;
      if (json) {
        out.path = `${prefix}llm`;
        const m = intent.fromModel(json, { sports, now });
        kind = m.intent;
        parsed = m.parsed.found || m.parsed.unknownSport ? m.parsed : rules;
        refine = m.refine;
      } else {
        out.path = `${prefix}llm-failed-then-rules`;
      }
    } else if (!rules.found) {
      out.specs.push(text(REPLIES.dailyLimit));
      return undefined;
    }
  }

  if (kind === 'greeting') return showSports(ctx, now, out, GREETING);
  if (kind === 'sports') return showSports(ctx, now, out, OTHER_SPORT);
  // The model says it is not about finding sport: do not let a stray word ("in Paris") become an area
  if (kind === 'other') return showSports(ctx, now, out, `I didn't quite get that. ${OTHER_SPORT}`);
  if (kind === 'organisers') {
    return showOrganisers(parsed.sportKey || ctx.last?.sportKey || null, parsed.sportName || ctx.last?.sportName || null, ctx, now, out);
  }

  if (parsed.unknownSport) {
    const shown = await weekSports(now);
    out.specs.push(
      shown.length > 0
        ? sportsSpec(shown, `I couldn't find any ${parsed.unknownSport} on Rally right now. Here's what's on:`)
        : text(REPLIES.noEvents)
    );
    return undefined;
  }
  if (!parsed.found) {
    // Not a search we understand: offer the sports rather than apologising
    return showSports(ctx, now, out, `I didn't quite get that. ${OTHER_SPORT}`);
  }

  const filters = intent.mergeFilters(ctx.last, parsed, { refine, now });

  if (voice && !filters.nearMe) {
    // Voice notes: offer the nearest courts, but only when some matching event has a map position
    const probe = await eventQuery.searchEvents({ ...queryOf(filters, { now, origin: null, offset: 0 }), limit: 1 });
    if (probe.anyCoords) {
      if (isFreshLocation(ctx, now)) return showFilters({ ...filters, nearMe: true }, ctx, now, out);
      ctx.last = { ...filters, offset: 0 };
      ctx.paging = null;
      ctx.awaiting = 'location';
      const spec = {
        kind: 'buttons',
        body: `Got it: *${intent.describeFilters(filters)}*. Want the nearest courts?`,
        buttons: [
          { title: 'Send location', id: 'locmsg' },
          { title: 'Anywhere', id: 'anywhere' },
        ],
      };
      out.specs.push(spec);
      ctx.offered = offeredOf(spec);
      return undefined;
    }
  }
  return showFilters(filters, ctx, now, out);
}

async function onVoice(msg, ctx, now, out, deps) {
  if (!deps.llm.isEnabled()) {
    out.specs.push(text(REPLIES.noVoice));
    return undefined;
  }
  if (!(await withinDailyLimit(deps.from, now))) {
    out.specs.push(text(REPLIES.dailyLimit));
    return undefined;
  }
  let heard;
  const started = Date.now();
  try {
    const buffer = await deps.downloadMedia(msg.mediaUrl);
    out.downloadMs = Date.now() - started;
    heard = await deps.llm.transcribe({ buffer, mime: msg.mediaType });
  } catch (error) {
    console.warn(`⚠️ WhatsApp bot: voice note failed (${error.message})`);
    heard = '';
  }
  out.transcribeMs = Date.now() - started - (out.downloadMs || 0);
  if (!heard) {
    out.specs.push(text(REPLIES.badVoice));
    return undefined;
  }
  return onText(heard, ctx, now, out, deps, { voice: true });
}

async function route(msg, ctx, now, out, deps) {
  if (msg.latitude !== undefined && msg.longitude !== undefined) {
    out.path = 'pin';
    return onLocation(msg, ctx, now, out);
  }

  if (msg.mediaUrl && /^audio\//i.test(msg.mediaType || '')) {
    out.path = 'voice';
    return onVoice(msg, ctx, now, out, deps);
  }
  if (msg.numMedia > 0 && !String(msg.text || '').trim()) {
    out.specs.push(text(REPLIES.nonText));
    return undefined;
  }

  const tapId = msg.buttonPayload || msg.listId || intent.matchOffered(msg.text, ctx.offered);
  const payload = intent.parsePayload(tapId);
  if (payload) {
    out.path = msg.buttonPayload || msg.listId ? 'tap' : 'tap-from-title';
    return onTap(payload, ctx, now, out);
  }

  if (!String(msg.text || '').trim()) {
    out.specs.push(text(REPLIES.nonText));
    return undefined;
  }
  return onText(msg.text, ctx, now, out, deps);
}

// ─── entry point ────────────────────────────────────────────────────────────────────────────

/**
 * Handle one inbound WhatsApp message end to end. Never throws.
 *
 * @param {object} msg  { from, to, text, buttonPayload, listId, latitude, longitude, address, label,
 *                        numMedia, mediaUrl, mediaType, messageSid }   (see webhook.controller)
 * @param {object} deps { sender: {sendAll}, sendTyping?, llm?, downloadMedia?, now? }
 */
async function handleInbound(msg, deps) {
  const now = deps.now || new Date();
  const llm = deps.llm || llmDefault;
  const full = { ...deps, llm, from: msg.from };
  const started = Date.now();
  const timings = {};
  const out = { specs: [], path: 'text' };

  // Show "typing…" (and mark the message read) straight away; never wait for it
  if (deps.sendTyping) Promise.resolve(deps.sendTyping(msg.messageSid)).catch(() => {});

  try {
    let t = Date.now();
    const ctx = await loadCtx(msg.from, now);
    timings.load = Date.now() - t;
    if (msg.messageSid && ctx.lastSid === msg.messageSid) return; // Twilio redelivered it

    t = Date.now();
    await route(msg, ctx, now, out, full);
    timings.work = Date.now() - t;
    for (const k of ['llmMs', 'downloadMs', 'transcribeMs']) if (out[k] !== undefined) timings[k] = out[k];
    if (out.specs.length === 0) out.specs.push(text(REPLIES.error));

    ctx.lastSid = msg.messageSid || null;
    t = Date.now();
    await Promise.all([saveCtx(msg.from, ctx, now), deps.sender.sendAll(out.specs)]);
    timings.sendAndSave = Date.now() - t;
  } catch (error) {
    console.error('❌ WhatsApp bot error:', error);
    try {
      await deps.sender.sendAll([text(REPLIES.error)]);
    } catch (sendError) {
      console.error('❌ WhatsApp bot: could not send the error reply:', sendError.message);
    }
  } finally {
    // work = Mongo + (OpenAI | transcription) + building the reply; the others are broken out so each path can be timed
    if (debugOn()) console.log(`[wa] path=${out.path} total=${Date.now() - started}ms ${JSON.stringify(timings)}`);
  }
}

module.exports = { handleInbound, REPLIES, clearCaches, PAGE_SIZE };
