/**
 * Conversation state for the WhatsApp bot, kept in MongoDB (collection `whatsappBotSessions`).
 *
 * It is NOT kept in memory: the API runs serverless / clustered, so consecutive messages from
 * the same person can land on different processes.
 *
 * Privacy: the key is a SHA-256 hash of the phone number, so the collection holds no phone
 * numbers. The bot replies inside the webhook response and never needs to message anyone first.
 * Entries expire after SESSION_TTL_MS of inactivity (enforced on read; the TTL index on
 * `_expireAt`, registered in scripts/createIndexes.js, is only background cleanup).
 */
const crypto = require('crypto');
const { getDB } = require('../../config/database');

const COLLECTION = 'whatsappBotSessions';
const SESSION_TTL_MS = 30 * 60 * 1000;

const keyFor = (phone) => crypto.createHash('sha256').update(String(phone)).digest('hex');

/** Date fields survive MongoDB as Dates, so no revival is needed; this just returns the saved state. */
async function loadSession(phone, now = new Date()) {
  const doc = await getDB().collection(COLLECTION).findOne({ _id: keyFor(phone) });
  if (!doc || !doc._expireAt || doc._expireAt <= now) return null;
  return doc.state || null;
}

async function saveSession(phone, state, now = new Date()) {
  await getDB()
    .collection(COLLECTION)
    .updateOne(
      { _id: keyFor(phone) },
      { $set: { state, updatedAt: now, _expireAt: new Date(now.getTime() + SESSION_TTL_MS) } },
      { upsert: true }
    );
}

async function clearSession(phone) {
  await getDB().collection(COLLECTION).deleteOne({ _id: keyFor(phone) });
}

module.exports = { loadSession, saveSession, clearSession, keyFor, SESSION_TTL_MS, COLLECTION };
