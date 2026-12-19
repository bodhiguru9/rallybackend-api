/**
 * WhatsApp "typing…" indicator (Twilio Typing Indicators, Public Beta).
 *
 *   POST https://messaging.twilio.com/v3/Indicators/Typing.json
 *   { "channel": "WHATSAPP", "messageId": "<SM... of the inbound message>" }
 *
 * It also marks the person's message as read, and clears when our reply is delivered or after 25
 * seconds. It is fire-and-forget: callers never wait for it, and it never throws, because a
 * missing indicator must not hold up or break an answer.
 *
 * Twilio's example authenticates with an API key. We use TWILIO_API_KEY/TWILIO_API_SECRET when
 * they are set and otherwise the account SID and auth token (whether Twilio accepts those here is
 * not stated in its docs; a refusal is logged once and ignored).
 */
const URL = 'https://messaging.twilio.com/v3/Indicators/Typing.json';
const TIMEOUT_MS = 3000;

let warned = false;

function credentials(env) {
  if (env.TWILIO_API_KEY && env.TWILIO_API_SECRET) return [env.TWILIO_API_KEY, env.TWILIO_API_SECRET];
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) return [env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN];
  return null;
}

/** @returns {Promise<boolean>} whether Twilio accepted it (callers ignore this) */
async function sendTyping(messageSid, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  if (!messageSid || env.WHATSAPP_TYPING === 'off' || typeof fetchImpl !== 'function') return false;
  const creds = credentials(env);
  if (!creds) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${creds[0]}:${creds[1]}`).toString('base64')}`,
      },
      body: JSON.stringify({ channel: 'WHATSAPP', messageId: messageSid }),
      signal: controller.signal,
    });
    if (!res.ok && !warned) {
      warned = true;
      console.warn(`⚠️ WhatsApp bot: typing indicator refused (HTTP ${res.status}). Replies still work; it just will not show "typing…".`);
    }
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** For tests. */
const resetWarning = () => {
  warned = false;
};

module.exports = { sendTyping, resetWarning };
