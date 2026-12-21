/**
 * Gives existing events a map position so the WhatsApp bot's "near me" works for them.
 *
 * Events made before the app sends coordinates only have their address text. This looks each
 * distinct address up once with Google's Geocoding API and saves the result on the event as
 * geoLatitude / geoLongitude / geoPlaceId. It never touches eventLatitude / eventLongitude (those
 * are the position an organiser picked in the app, and the app's map prefers them over the address),
 * so the app is not affected. Only the bot reads the geo* fields.
 *
 *   node scripts/backfill-event-coordinates.js            preview only: shows what it would save
 *   node scripts/backfill-event-coordinates.js --apply    saves it
 *   --limit 20                                            look at only 20 distinct addresses
 *
 * Needs GOOGLE_MAPS_API_KEY in .env (Geocoding API enabled on it):
 *   node scripts/set-openai-key.js GOOGLE_MAPS_API_KEY
 *
 * It reads upcoming public events from the database in .env. With --apply it writes only the geo*
 * fields on events that have no coordinates yet. Safe to run again: events already done are skipped.
 */
/* eslint-disable no-console */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { connectDB, closeDB, getDB } = require('../src/config/database');
const { publicFilter, dateRangeFilter } = require('../src/services/whatsappBot/eventQuery');

const apply = process.argv.includes('--apply');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg > -1 ? Number(process.argv[limitArg + 1]) || 0 : 0;
const PAUSE_MS = 120; // well under Google's rate limit

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function geocode(address, key) {
  const url =
    'https://maps.googleapis.com/maps/api/geocode/json?' +
    new URLSearchParams({ address, components: 'country:AE', region: 'ae', key });
  const res = await fetch(url);
  const json = await res.json();
  if (json.status === 'ZERO_RESULTS') return null;
  if (json.status !== 'OK') {
    throw new Error(`Google said ${json.status}${json.error_message ? `: ${json.error_message}` : ''}`);
  }
  const top = json.results[0];
  return {
    lat: top.geometry.location.lat,
    lng: top.geometry.location.lng,
    placeId: top.place_id,
    precision: top.geometry.location_type, // ROOFTOP is exact, APPROXIMATE is area-level
    formatted: top.formatted_address,
  };
}

async function main() {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) throw new Error('GOOGLE_MAPS_API_KEY is not in .env. Run: node scripts/set-openai-key.js GOOGLE_MAPS_API_KEY');

  await connectDB();
  const events = getDB().collection('events');

  const todo = await events
    .find({
      ...publicFilter(),
      ...dateRangeFilter(new Date(), null),
      eventLocation: { $type: 'string', $ne: '' },
      eventLatitude: { $not: { $type: 'number' } },
      geoLatitude: { $exists: false },
    })
    .project({ _id: 1, eventLocation: 1 })
    .toArray();

  const byAddress = new Map();
  for (const e of todo) {
    const address = clean(e.eventLocation);
    if (!address) continue;
    const k = address.toLowerCase();
    if (!byAddress.has(k)) byAddress.set(k, { address, ids: [] });
    byAddress.get(k).ids.push(e._id);
  }
  let groups = [...byAddress.values()];
  if (LIMIT > 0) groups = groups.slice(0, LIMIT);

  console.log(`${todo.length} upcoming public events without a map position, ${byAddress.size} distinct addresses.`);
  console.log(`${apply ? 'SAVING' : 'Preview only (add --apply to save)'}: looking up ${groups.length} address(es).\n`);

  let saved = 0;
  let missed = 0;
  for (const g of groups) {
    let hit;
    try {
      hit = await geocode(g.address, key);
    } catch (error) {
      console.error(`Stopping: ${error.message}`);
      break;
    }
    if (!hit) {
      missed += 1;
      console.log(`  no match   "${g.address}"  (${g.ids.length} event${g.ids.length === 1 ? '' : 's'})`);
    } else {
      console.log(`  ${hit.precision.padEnd(10)} "${g.address}"  ->  ${hit.formatted}  (${hit.lat.toFixed(5)}, ${hit.lng.toFixed(5)})  x${g.ids.length}`);
      if (apply) {
        await events.updateMany(
          { _id: { $in: g.ids } },
          { $set: { geoLatitude: hit.lat, geoLongitude: hit.lng, geoPlaceId: hit.placeId, geoPrecision: hit.precision, geoLookedUpAt: new Date() } }
        );
      }
      saved += g.ids.length;
    }
    await sleep(PAUSE_MS);
  }

  console.log(`\n${apply ? 'Saved a position on' : 'Would save a position on'} ${saved} event(s); ${missed} address(es) had no match.`);
  if (!apply && saved > 0) console.log('Looks right? Run it again with --apply.');
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => closeDB().catch(() => {}));
