/**
 * Text formatting for WhatsApp replies. Pure functions: no database, no network.
 */
const dt = require('./dubaiTime');
const { formatKm } = require('./geo');

const truncate = (s, max) => {
  const str = String(s ?? '').trim();
  return str.length <= max ? str : `${str.slice(0, max - 1).trimEnd()}…`;
};

/** "Today 7 PM", "Tomorrow 8 PM", "Fri 8 PM", then "Fri 25 Dec 7:30 PM" beyond a week. */
function shortWhen(date, now) {
  const days = Math.round((dt.dubaiStartOfDay(date, 0) - dt.dubaiStartOfDay(now, 0)) / dt.DAY_MS);
  const time = dt.formatTime(date).replace(':00 ', ' ');
  let day;
  if (days === 0) day = 'Today';
  else if (days === 1) day = 'Tomorrow';
  else if (days > 1 && days < 7) day = dt.formatDay(date).slice(0, 3);
  else day = dt.formatDay(date);
  return `${day} ${time}`;
}

/** First part of a long address: "Al Barsha 1, Dubai, United Arab Emirates" -> "Al Barsha 1". */
function shortPlace(location) {
  if (!location) return '';
  return truncate(String(location).split(',')[0], 30);
}

function spotsText(e) {
  if (e.full) return 'Full';
  if (e.spotsLeft === null || e.spotsLeft === undefined) return '';
  return e.spotsLeft === 1 ? '1 spot' : `${e.spotsLeft} spots`;
}

/**
 * Three short lines per event, the link on its own line so WhatsApp makes it tappable:
 *   *Today 7 PM* · Badminton 4 All
 *   Al Barsha · 0.8 km · AED 40 · 4 spots
 *   https://backend2.rallysports.ae/event/E123
 */
function eventLine(e, now) {
  const details = [
    shortPlace(e.location),
    typeof e.km === 'number' ? formatKm(e.km) : '',
    e.price > 0 ? (e.priceMax ? `AED ${e.price}-${e.priceMax}` : `AED ${e.price}`) : 'Free',
    spotsText(e),
    e.registrationClosed ? 'Registration closed' : '',
    e.needsApproval ? 'Approval needed' : '',
  ].filter(Boolean);
  const lines = [`*${shortWhen(e.startsAt, now)}* · ${truncate(e.name, 40)}`, details.join(' · ')];
  if (e.url) lines.push(e.url);
  return lines.join('\n');
}

const BODY_MAX = 1000; // WhatsApp list / button bodies allow 1024 characters

/**
 * Header, then the events, never longer than a WhatsApp interactive body allows.
 * Events are dropped from the end rather than cut in half; at least one is always kept.
 */
function eventsBody({ header, events, now, footer = '' }) {
  const lines = events.map((e) => eventLine(e, now));
  const build = (n) => [header, ...lines.slice(0, n), footer].filter(Boolean).join('\n\n');
  let n = lines.length;
  while (n > 1 && build(n).length > BODY_MAX) n -= 1;
  return { body: truncate(build(n), BODY_MAX), shown: n };
}

/** Plain text messages are capped at 1600 characters by Twilio; split between paragraphs. */
function splitText(text, max = 1500) {
  const parts = [];
  let rest = String(text).trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

const titleCase = (s) => String(s).replace(/\b\w/g, (c) => c.toUpperCase());

module.exports = { truncate, shortWhen, shortPlace, eventLine, eventsBody, splitText, titleCase, BODY_MAX };
