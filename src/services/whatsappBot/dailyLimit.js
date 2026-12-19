/**
 * Per-person daily allowance for messages that cost money (an OpenAI call or a voice note).
 * Taps on buttons and lists never come here. Counted in the bot's session collection under a hashed phone key.
 */
const { getDB } = require('../../config/database');
const { keyFor, COLLECTION } = require('./state');
const dt = require('./dubaiTime');

const DEFAULT_DAILY_LIMIT = 60;

/** Counts this message against the sender's daily allowance. Anyone can text the number, and each OpenAI call costs money. */
async function withinDailyLimit(from, now) {
  const limit = Number(process.env.WHATSAPP_AGENT_DAILY_LIMIT) || DEFAULT_DAILY_LIMIT;
  const day = dt.dubaiStartOfDay(now).toISOString();
  const doc = await getDB()
    .collection(COLLECTION)
    .findOneAndUpdate(
      { _id: `usage:${keyFor(from)}:${day}` },
      { $inc: { count: 1 }, $setOnInsert: { _expireAt: new Date(now.getTime() + 2 * dt.DAY_MS) } },
      { upsert: true, returnDocument: 'after' }
    );
  return doc.count <= limit;
}

module.exports = { withinDailyLimit, DEFAULT_DAILY_LIMIT };
