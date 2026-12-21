/**
 * Date helpers for the WhatsApp bot. Everything is computed in Asia/Dubai (UTC+4, no DST),
 * never in the server's local timezone, so "today" / "tomorrow" / "evening" mean the same
 * thing wherever the backend runs.
 *
 * Trick used throughout: shift an instant by +4h, then read it with the getUTC* getters to
 * get Dubai wall-clock fields. Shift back by -4h to turn Dubai wall-clock into an instant.
 */

const OFFSET_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const toDubai = (date) => new Date(date.getTime() + OFFSET_MS);

/** Instant of Dubai midnight, `addDays` days from the Dubai day containing `date`. */
function dubaiStartOfDay(date, addDays = 0) {
  const d = toDubai(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + addDays) - OFFSET_MS);
}

const dubaiHour = (date) => toDubai(date).getUTCHours();
const dubaiWeekday = (date) => toDubai(date).getUTCDay();

/** "Tue 16 Dec" */
function formatDay(date) {
  const d = toDubai(date);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** "7:00 PM" */
function formatTime(date) {
  const d = toDubai(date);
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, '0');
  return `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "Tue 16 Dec, 7:00 PM" */
const formatDateTime = (date) => `${formatDay(date)}, ${formatTime(date)}`;

// ─── Date ranges (all return { start, end, label }, end exclusive) ──────────────────────

function dayRange(now, offsetDays) {
  const start = dubaiStartOfDay(now, offsetDays);
  return { start, end: new Date(start.getTime() + DAY_MS), label: formatDay(start) };
}

const todayRange = (now) => ({ ...dayRange(now, 0), label: 'Today' });
const tomorrowRange = (now) => ({ ...dayRange(now, 1), label: 'Tomorrow' });

/** UAE weekend = Saturday + Sunday. On a weekend day it covers what is left of it. */
function weekendRange(now) {
  const dow = dubaiWeekday(now);
  let from;
  let days;
  if (dow === 0) { from = 0; days = 1; } // Sunday: only today left
  else if (dow === 6) { from = 0; days = 2; } // Saturday: today + Sunday
  else { from = 6 - dow; days = 2; }
  const start = dubaiStartOfDay(now, from);
  return { start, end: new Date(start.getTime() + days * DAY_MS), label: 'This weekend' };
}

function next7Range(now) {
  const start = dubaiStartOfDay(now, 0);
  return { start, end: new Date(start.getTime() + 7 * DAY_MS), label: 'Next 7 days' };
}

/** What a search covers when no date is given: today and the next 29 days. */
const DEFAULT_DAYS = 30;
function defaultRange(now) {
  const start = dubaiStartOfDay(now, 0);
  return { start, end: new Date(start.getTime() + DEFAULT_DAYS * DAY_MS), label: `Next ${DEFAULT_DAYS} days` };
}

/** Everything upcoming (used when the user does not care about the date). */
function anyDateRange(now) {
  return { start: now, end: new Date(now.getTime() + 90 * DAY_MS), label: 'Any date' };
}

// ─── Free-text date parsing ─────────────────────────────────────────────────────────────

const WEEKDAY_PATTERNS = [
  /\bsun(?:day)?\b/, /\bmon(?:day)?\b/, /\btue(?:s|sday)?\b/, /\bwed(?:nesday)?\b/,
  /\bthu(?:r|rs|rsday|rsday)?\b/, /\bfri(?:day)?\b/, /\bsat(?:urday)?\b/,
];
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

/** A real calendar date in Dubai, as a range; null when the date does not exist (e.g. 31/02). */
function ymdRange(now, year, month0, day) {
  const probe = new Date(Date.UTC(year, month0, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month0 || probe.getUTCDate() !== day) {
    return null;
  }
  const start = new Date(Date.UTC(year, month0, day) - OFFSET_MS);
  return { start, end: new Date(start.getTime() + DAY_MS), label: formatDay(start) };
}

/** A day/month without a year means the next time it occurs (so "5 jan" in December is next year). */
function resolveDayMonth(now, month0, day) {
  const thisYear = toDubai(now).getUTCFullYear();
  let range = ymdRange(now, thisYear, month0, day);
  if (range && range.end <= dubaiStartOfDay(now, 0)) {
    range = ymdRange(now, thisYear + 1, month0, day);
  }
  return range;
}

/** The next date (today included) whose day-of-month is `day`; months too short for it are skipped. */
function nextDayOfMonth(now, day) {
  if (day < 1 || day > 31) return null;
  const today = dubaiStartOfDay(now, 0);
  const d = toDubai(now);
  for (let i = 0; i < 13; i++) {
    const month = d.getUTCMonth() + i;
    const range = ymdRange(now, d.getUTCFullYear() + Math.floor(month / 12), month % 12, day);
    if (range && range.end > today) return range;
  }
  return null;
}

const monthIndex = (name) => MONTHS.findIndex((m) => name.slice(0, 3) === m.toLowerCase());

/**
 * Understand a typed date. Returns { start, end, label } or null.
 * Handles: today/tonight, tomorrow, weekend, next 7 days / this week, weekday names,
 * 2026-12-25, 25/12, 25-12-2026, 25 dec, dec 25th.
 */
function parseDateText(text, now) {
  const t = String(text || '').toLowerCase().trim();
  if (!t) return null;

  if (/\b(today|tonight|tdy)\b/.test(t)) return todayRange(now);
  if (/\b(tomorrow|tmrw|tmr|tomo)\b/.test(t)) return tomorrowRange(now);
  if (/\bweekend\b/.test(t)) return weekendRange(now);
  if (/\b(next 7 days|next week|this week|week)\b/.test(t)) return next7Range(now);

  let m = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (m) return ymdRange(now, +m[1], +m[2] - 1, +m[3]);

  m = t.match(/\b(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?\b/); // day first, as in the UAE
  if (m) {
    const day = +m[1];
    const month0 = +m[2] - 1;
    if (m[3]) {
      const year = m[3].length === 2 ? 2000 + +m[3] : +m[3];
      return ymdRange(now, year, month0, day);
    }
    return resolveDayMonth(now, month0, day);
  }

  m = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b`));
  if (m) return resolveDayMonth(now, monthIndex(m[2]), +m[1]);
  m = t.match(new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`));
  if (m) return resolveDayMonth(now, monthIndex(m[1]), +m[2]);

  // A bare day of the month: "25th", "on the 25", "on 25". The next time that day comes round.
  m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/) || t.match(/\bon\s+(?:the\s+)?(\d{1,2})\b(?!\s*(?::|am\b|pm\b))/);
  if (m) return nextDayOfMonth(now, +m[1]);

  for (let dow = 0; dow < 7; dow++) {
    if (WEEKDAY_PATTERNS[dow].test(t)) {
      const ahead = (dow - dubaiWeekday(now) + 7) % 7;
      const range = dayRange(now, ahead);
      return ahead === 0 ? { ...range, label: 'Today' } : range;
    }
  }
  return null;
}

// ─── Time of day ────────────────────────────────────────────────────────────────────────

// "Evening" is anything from 12 PM on (how Rally's players use the word), "afternoon" is the
// 12-5 PM slice of it, and "night" is from 6 PM through the small hours.
const TIME_BANDS = {
  morning: { label: 'Morning', fromHour: 0, toHour: 12 },
  afternoon: { label: 'Afternoon', fromHour: 12, toHour: 17 },
  evening: { label: 'Evening', fromHour: 12, toHour: 24 },
  night: { label: 'Night', fromHour: 18, toHour: 24, earlyToHour: 5 },
};

/** True when the instant falls in the band (Dubai time). 'any' always matches. */
function inTimeBand(date, band) {
  const spec = TIME_BANDS[band];
  if (!spec) return true;
  const h = dubaiHour(date);
  return (h >= spec.fromHour && h < spec.toHour) || (spec.earlyToHour !== undefined && h < spec.earlyToHour);
}

module.exports = {
  OFFSET_MS,
  DAY_MS,
  TIME_BANDS,
  dubaiStartOfDay,
  dubaiHour,
  dubaiWeekday,
  formatDay,
  formatTime,
  formatDateTime,
  todayRange,
  tomorrowRange,
  weekendRange,
  next7Range,
  defaultRange,
  DEFAULT_DAYS,
  anyDateRange,
  parseDateText,
  inTimeBand,
};
