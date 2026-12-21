/**
 * Rebuild the seat counters of price-tiered events from the real joins (safety net, idempotent).
 *
 *   node scripts/reconcileTierCounters.js            -> DRY RUN: prints counters that differ from the joins
 *   node scripts/reconcileTierCounters.js --apply    -> rewrites those counters
 *
 * The seat counter (`eventOccupancy`) is what the event page and the booking checks read for tier availability.
 * Every join, guest add / removal and leave keeps it exact, so this should report nothing. Run it if a counter is
 * ever suspected to be off (for example after restoring a backup). Upcoming events only.
 * Always point DB_NAME / MONGODB_URI at the intended database first.
 */
require('dotenv').config();
const { connectDB, closeDB, getDB } = require('../src/config/database');
const EventJoin = require('../src/models/EventJoin');

const sameCounts = (a = {}, b = {}) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => (Number(a[k]) || 0) === (Number(b[k]) || 0));
};

async function main() {
  const apply = process.argv.includes('--apply');
  await connectDB();
  const db = getDB();
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000); // events are stored as dates or ISO strings

  const events = await db
    .collection('events')
    .find({ hasTiers: true, $or: [{ eventDateTime: { $gte: cutoff } }, { eventDateTime: { $gte: cutoff.toISOString() } }] })
    .project({ _id: 1, eventId: 1, eventDateTime: 1 })
    .toArray();
  console.log(`Checking ${events.length} tiered event(s)${apply ? ' (applying fixes)' : ' (dry run)'}`);

  let off = 0;
  for (const event of events) {
    const occ = EventJoin.normalizeOccurrence(event.eventDateTime);
    const [counter, reserved, tiers] = await Promise.all([
      EventJoin.getOccupancy(event._id, occ),
      EventJoin.getParticipantCount(event._id, occ),
      EventJoin._countTierSeats(event._id, occ),
    ]);
    const matches = counter && counter.reserved === reserved && sameCounts(counter.tiers, tiers);
    if (matches) continue;
    off += 1;
    console.log(
      `${event.eventId}: counter ${JSON.stringify(counter && { reserved: counter.reserved, tiers: counter.tiers })}` +
      ` but joins say ${JSON.stringify({ reserved, tiers })}`
    );
    if (apply) await EventJoin.rebuildOccupancy(event._id, occ);
  }

  console.log(off === 0 ? 'All counters match the joins.' : `${off} counter(s) ${apply ? 'rebuilt' : 'differ (run with --apply)'}.`);
  await closeDB();
}

main().catch(async (err) => {
  console.error(err);
  try { await closeDB(); } catch (e) { /* ignore */ }
  process.exit(1);
});
