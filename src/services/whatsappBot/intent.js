/**
 * Understanding what a person sent, without a network call.
 *
 *   - Tapped buttons and list items carry an id like "sport:badminton" (parsePayload).
 *   - Short typed messages ("hi", "football", "tonight", "more") are read with rules (quickIntent,
 *     ruleParse), so they are answered instantly.
 *   - Longer typed messages go to OpenAI once (llm.parseMessage); if that fails, ruleParse is the
 *     fallback, so typed text never ends in an apology.
 *
 * Filters, everywhere in the bot:
 *   { sportKey, sportName, range:{start,end,label}, band, afterHour, price, area, organiser, nearMe }
 */
const dt = require('./dubaiTime');

// ─── payloads ───────────────────────────────────────────────────────────────────────────────

const PAYLOAD_KINDS = new Set(['sports', 'sport', 'orgs', 'org', 'near', 'locmsg', 'area', 'anywhere', 'more']);

/** Ids are "kind" or "kind:arg|arg". Anything else is not ours. */
function parsePayload(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const m = text.match(/^([a-z]+)(?::(.*))?$/s);
  if (!m || !PAYLOAD_KINDS.has(m[1])) return null;
  return { kind: m[1], args: m[2] === undefined ? [] : m[2].split('|') };
}

/** Pipes and colons are separators in ids, so they are removed from names put into one. */
const idPart = (s) => String(s).replace(/[|:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);

const normalize = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[…]/g, '')
    .replace(/[^a-z0-9؀-ۿ]+/g, ' ')
    .trim();

/**
 * Some WhatsApp interactions (list selections in particular) may come back as the visible title
 * rather than the id. Match the text against what we last offered.
 */
function matchOffered(text, offered) {
  const t = normalize(text);
  if (!t || !Array.isArray(offered)) return null;
  // Exact only: Twilio returns the title we sent (already cut to fit), and a looser match would
  // mistake "football near me" for a tap on "Football".
  const exact = offered.filter((o) => normalize(o.title) === t);
  return exact.length === 1 ? exact[0].id : null;
}

// ─── quick intents ──────────────────────────────────────────────────────────────────────────

function quickIntent(text) {
  const t = String(text || '').trim();
  if (/^(hi+|hello+|hey+|hola|salam+|salaam|marhaba|yo|start|menu|help|restart|reset)[\s!.?]*$/i.test(t)) return 'greeting';
  if (/^(more|next|show more|more sessions|more events)[\s!.?]*$/i.test(t)) return 'more';
  if (/\b(forget|delete|clear|remove)\b.*\b(location|address)\b/i.test(t)) return 'forget';
  if (/^(by )?organi[sz]ers?[\s!.?]*$/i.test(t)) return 'organisers';
  if (/^(other|another|different) sports?[\s!.?]*$/i.test(t) || /^sports?[\s!.?]*$/i.test(t)) return 'sports';
  return null;
}

// ─── sports and areas ───────────────────────────────────────────────────────────────────────

const SPORT_ALIASES = { soccer: 'football', footy: 'football', 'foot ball': 'football', cricket: 'cricket' };

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The available sport named inside free text, or null. Longest names first ("5 a side football" before "football"). */
function findSport(text, sports) {
  const t = ` ${normalize(text)} `;
  if (!t.trim()) return null;
  const byLength = [...sports].sort((a, b) => b.key.length - a.key.length);
  for (const s of byLength) {
    const key = normalize(s.key);
    if (key && new RegExp(`\\b${escapeRegex(key)}s?\\b`).test(t)) return s;
  }
  for (const [alias, target] of Object.entries(SPORT_ALIASES)) {
    if (new RegExp(`\\b${escapeRegex(alias)}\\b`).test(t)) {
      const s = sports.find((x) => normalize(x.key) === target);
      if (s) return s;
    }
  }
  return null;
}

/** A sport name from the model ("Badminton", "padel") matched to an available sport. */
function matchSportName(name, sports) {
  const n = normalize(name);
  if (!n) return null;
  const exact = sports.find((s) => normalize(s.key) === n || normalize(s.name) === n);
  if (exact) return exact;
  const alias = SPORT_ALIASES[n];
  if (alias) {
    const s = sports.find((x) => normalize(x.key) === alias);
    if (s) return s;
  }
  const loose = sports.filter((s) => {
    const k = normalize(s.key);
    return k.includes(n) || n.includes(k);
  });
  return loose.sort((a, b) => b.count - a.count)[0] || null;
}

// Short names people type, and what Rally organisers write in the location field.
const AREA_ALIASES = {
  jlt: ['JLT', 'Jumeirah Lakes Towers', 'Jumeirah Lake Towers'],
  jvc: ['JVC', 'Jumeirah Village Circle'],
  jvt: ['JVT', 'Jumeirah Village Triangle'],
  jbr: ['JBR', 'Jumeirah Beach Residence'],
  difc: ['DIFC', 'Dubai International Financial'],
  dso: ['DSO', 'Dubai Silicon Oasis'],
  dip: ['DIP', 'Dubai Investment Park'],
  'sports city': ['Sports City', 'Dubai Sports City'],
  marina: ['Marina', 'Dubai Marina'],
  'business bay': ['Business Bay'],
  downtown: ['Downtown', 'Downtown Dubai'],
  'barsha heights': ['Barsha Heights', 'Tecom'],
  'al barsha': ['Al Barsha', 'Barsha'],
  barsha: ['Barsha'],
  'al quoz': ['Al Quoz', 'Quoz'],
  mirdif: ['Mirdif'],
};

/** Strings the event's location text may contain for this area. */
function areaTerms(area) {
  const a = normalize(area);
  if (!a) return [];
  const terms = new Set([String(area).trim()]);
  for (const t of AREA_ALIASES[a] || []) terms.add(t);
  return [...terms].filter((t) => t.length >= 2);
}

// ─── dates ──────────────────────────────────────────────────────────────────────────────────

const defaultRange = (now) => dt.defaultRange(now);

/** Plain label for a range: Today, Tomorrow, "Fri 19 Dec", "Fri 19 Dec – Sat 20 Dec", "Next 30 days". */
function labelRange(start, endExclusive, now) {
  const days = Math.round((endExclusive - start) / dt.DAY_MS);
  const first = dt.dubaiStartOfDay(start, 0);
  const diff = Math.round((first - dt.dubaiStartOfDay(now, 0)) / dt.DAY_MS);
  if (days === 1) return diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : dt.formatDay(first);
  if (days === 7 && diff === 0) return 'Next 7 days';
  if (days === dt.DEFAULT_DAYS && diff === 0) return dt.defaultRange(now).label;
  const last = new Date(endExclusive.getTime() - dt.DAY_MS);
  return `${dt.formatDay(first)} – ${dt.formatDay(last)}`;
}

/** YYYY-MM-DD (Dubai) to the instant of that day's Dubai midnight, or null for a date that does not exist. */
function parseDay(value) {
  const m = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2] - 1, +m[3]];
  const probe = new Date(Date.UTC(y, mo, d));
  if (probe.getUTCMonth() !== mo || probe.getUTCDate() !== d) return null;
  return new Date(probe.getTime() - dt.OFFSET_MS);
}

function rangeFromDates(from, to, now) {
  const start = parseDay(from);
  const last = parseDay(to || from);
  if (!start && !last) return null;
  const s = start || dt.dubaiStartOfDay(now, 0);
  const l = last || new Date(s.getTime());
  let end = new Date(l.getTime() + dt.DAY_MS);
  if (end <= s) end = new Date(s.getTime() + dt.DAY_MS);
  return { start: s, end, label: labelRange(s, end, now) };
}

// ─── rule-based parsing ─────────────────────────────────────────────────────────────────────

function hourFrom(h, mer) {
  let hour = Number(h);
  if (!Number.isInteger(hour) || hour < 0 || hour > 24) return null;
  if (mer === 'pm' && hour < 12) hour += 12;
  else if (mer === 'am' && hour === 12) hour = 0;
  else if (!mer && hour >= 1 && hour <= 11) hour += 12; // "after 7" almost always means 7 PM
  return hour === 24 ? null : hour;
}

const AREA_STOP = '(?:after|before|from|tonight|today|tomorrow|this|next|on|for|at|under|below|over|above|and|with|please|pls|in|around)';

/**
 * Read filters out of free text. Returns only what it found; `found` is false when nothing was.
 * @returns {{found: boolean, sportKey?, sportName?, range?, band?, afterHour?, price?, area?, nearMe?}}
 */
function ruleParse(text, { sports = [], now = new Date() } = {}) {
  const t = String(text || '').toLowerCase();
  const out = {};

  const sport = findSport(t, sports);
  if (sport) {
    out.sportKey = sport.key;
    out.sportName = sport.name;
  }

  const range = dt.parseDateText(t, now);
  if (range) out.range = range;

  if (/\btonight\b/.test(t) || /\bnight\b/.test(t)) out.band = 'night';
  else if (/\bevening\b/.test(t)) out.band = 'evening';
  else if (/\bmorning\b/.test(t)) out.band = 'morning';
  else if (/\bafternoon\b/.test(t)) out.band = 'afternoon';

  const after = t.match(/\b(?:after|from|starting|post)\s+(\d{1,2})(?::\d{2})?\s*(am|pm)?\b/);
  if (after) {
    const hour = hourFrom(after[1], after[2]);
    if (hour !== null) out.afterHour = hour;
  }

  const under = t.match(/\b(?:under|below|less than|up to|upto|max(?:imum)?|cheaper than)\s*(?:aed\s*)?(\d+)/);
  const over = t.match(/\b(?:over|above|more than|min(?:imum)?)\s*(?:aed\s*)?(\d+)/);
  if (/\bfree\b/.test(t)) out.price = { lte: 0 };
  else if (under) out.price = { lte: Number(under[1]) };
  else if (over) out.price = { gte: Number(over[1]) };

  if (/\b(near me|nearby|nearest|close to me|closest to me|around me|my (?:house|home|place|location|area))\b/.test(t)) {
    out.nearMe = true;
  } else {
    const area = t.match(new RegExp(`\\b(?:near|in|at|around|by)\\s+(?!me\\b|my\\b|the\\b|a\\b|an\\b|this\\b|next\\b)([a-z][a-z' ]{1,28}?)(?=\\s+${AREA_STOP}\\b|\\s*$|[,.!?])`));
    if (area && !/^(morning|afternoon|evening|night|weekend|week|day)\b/.test(area[1])) out.area = area[1].trim();
  }

  // "all events on the 25th", "what's on tomorrow": a search that names no sport
  if (!out.sportKey && /\b(events?|sessions?|games?|activities|anything|everything|what'?s on|what is on|what'?s happening)\b/.test(t)) {
    out.everything = true;
  }

  out.found = Object.keys(out).length > 0;
  return out;
}

/** True when the rules fully cover a short message, so no OpenAI call is needed. */
function rulesAreEnough(text, parsed) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length > 3 || !parsed.found) return false;
  if (parsed.area || parsed.price || parsed.afterHour !== undefined || parsed.nearMe) return false;
  // A search needs no sport any more: "tomorrow evening" or "all events" is a whole request
  return !!(parsed.sportKey || parsed.everything || parsed.range || parsed.band);
}

// ─── model output -> filters ────────────────────────────────────────────────────────────────

/**
 * Turn the model's JSON into the same shape ruleParse returns, validating everything it said.
 * `unknownSport` is set when a sport was named that Rally has nothing for.
 */
function fromModel(json, { sports = [], now = new Date() } = {}) {
  const out = { found: false };
  if (!json || typeof json !== 'object') return { intent: 'other', parsed: out, refine: false };

  if (json.sport) {
    const s = matchSportName(json.sport, sports);
    if (s) {
      out.sportKey = s.key;
      out.sportName = s.name;
    } else {
      out.unknownSport = String(json.sport).slice(0, 40);
    }
  }
  const range = rangeFromDates(json.date_from, json.date_to, now);
  if (range) out.range = range;
  if (['morning', 'afternoon', 'evening', 'night'].includes(json.time_of_day)) out.band = json.time_of_day;
  if (json.intent === 'search' && !json.sport && json.refine !== true) out.everything = true;
  if (Number.isInteger(json.after_hour) && json.after_hour >= 0 && json.after_hour <= 23) out.afterHour = json.after_hour;

  const lte = Number.isFinite(json.max_price) && json.max_price >= 0 ? json.max_price : undefined;
  const gte = Number.isFinite(json.min_price) && json.min_price > 0 ? json.min_price : undefined;
  if (lte !== undefined || gte !== undefined) {
    out.price = {};
    if (lte !== undefined) out.price.lte = lte;
    if (gte !== undefined) out.price.gte = gte;
  }
  if (typeof json.area === 'string' && json.area.trim()) out.area = json.area.trim().slice(0, 40);
  if (json.near_me === true) out.nearMe = true;
  if (typeof json.organiser === 'string' && json.organiser.trim()) out.organiser = json.organiser.trim().slice(0, 60);

  out.found = Object.keys(out).length > 1;
  return { intent: json.intent, parsed: out, refine: json.refine === true };
}

// ─── filters ────────────────────────────────────────────────────────────────────────────────

/**
 * New filters = what was just asked for, plus what carries over from the previous search.
 * The sport always carries over (so "tonight" after "football" means football tonight); area,
 * price, organiser and so on carry over only when the message is a refinement.
 */
function mergeFilters(last, parsed, { refine, now }) {
  const base = last || {};
  const namedSport = !!parsed.sportKey;
  const keep = refine && !namedSport;
  // The sport carries over into a follow-up ("tonight" after "football"), but not into a fresh
  // search that names none ("all events on the 25th").
  const dropSport = parsed.unknownSport || (parsed.everything && !refine);
  return {
    sportKey: parsed.sportKey ?? (dropSport ? null : base.sportKey ?? null),
    sportName: parsed.sportName ?? (dropSport ? null : base.sportName ?? null),
    range: parsed.range ?? (keep ? base.range : null) ?? defaultRange(now),
    band: parsed.band ?? (keep ? base.band : null) ?? 'any',
    afterHour: parsed.afterHour ?? (keep ? base.afterHour : null) ?? null,
    price: parsed.price ?? (keep ? base.price : null) ?? null,
    area: parsed.area ?? (keep ? base.area : null) ?? null,
    organiser: parsed.organiser ?? (keep ? base.organiser : null) ?? null,
    nearMe: parsed.nearMe ?? (keep ? base.nearMe : false) ?? false,
  };
}

const hourLabel = (h) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;

function priceText(price) {
  if (!price) return '';
  if (price.lte === 0 && price.gte === undefined) return 'free';
  if (price.lte !== undefined && price.gte !== undefined) return `AED ${price.gte}-${price.lte}`;
  if (price.lte !== undefined) return `under AED ${price.lte}`;
  if (price.gte !== undefined) return `AED ${price.gte}+`;
  return '';
}

/** "Badminton · near Al Barsha · after 7 PM" */
function describeFilters(f) {
  const bits = [];
  bits.push(f.organiser || f.sportName || 'Events');
  if (f.organiser && f.sportName) bits.push(f.sportName);
  if (f.area) bits.push(`near ${f.area.replace(/\b\w/g, (c) => c.toUpperCase())}`);
  if (f.nearMe) bits.push('near you');
  const hasAfter = f.afterHour !== null && f.afterHour !== undefined;
  const p = priceText(f.price);
  const hasBand = f.band && f.band !== 'any';
  const isDefaultRange = !f.range || f.range.label === dt.defaultRange(new Date()).label;
  if (f.range && f.range.label === 'Today' && f.band === 'night') bits.push('Tonight');
  else {
    // "next 30 days" is the default, so it is only worth saying when nothing else narrows the search
    if (!isDefaultRange) bits.push(f.range.label);
    else if (!(f.area || f.nearMe || hasBand || hasAfter || p)) bits.push(`next ${dt.DEFAULT_DAYS} days`);
    if (hasBand) bits.push(f.band);
  }
  if (hasAfter) bits.push(`after ${hourLabel(f.afterHour)}`);
  if (p) bits.push(p);
  return bits.filter(Boolean).join(' · ');
}

/** "football tonight", "padel near jlt" — lower-case, for "No ___. Closest games:" */
function plainDescription(f) {
  const bits = [];
  bits.push((f.sportName || 'events').toLowerCase());
  if (f.area) bits.push(`near ${f.area}`);
  const label = f.range?.label;
  if (label === 'Today' && f.band === 'night') bits.push('tonight');
  else {
    if (label && label !== dt.defaultRange(new Date()).label) bits.push(label === 'Today' || label === 'Tomorrow' || label === 'This weekend' ? label.toLowerCase() : `on ${label}`);
    if (f.band && f.band !== 'any') bits.push(`in the ${f.band}`);
  }
  if (f.afterHour !== null && f.afterHour !== undefined) bits.push(`after ${hourLabel(f.afterHour)}`);
  const p = priceText(f.price);
  if (p) bits.push(p);
  return bits.join(' ');
}

module.exports = {
  parsePayload,
  idPart,
  normalize,
  matchOffered,
  quickIntent,
  findSport,
  matchSportName,
  areaTerms,
  labelRange,
  parseDay,
  rangeFromDates,
  ruleParse,
  rulesAreEnough,
  fromModel,
  mergeFilters,
  describeFilters,
  plainDescription,
  hourLabel,
};
