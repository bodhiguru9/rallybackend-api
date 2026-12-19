/**
 * Where the bot gets its template SIDs from:
 *   1. WHATSAPP_TEMPLATES, if set (no network); otherwise
 *   2. a one-off lookup by name in the Twilio account (GET https://content.twilio.com/v1/Content),
 *      cached in memory for 10 minutes. A failed lookup is retried after one minute.
 *
 * (2) means nothing has to be copied into the hosting environment: Elastic Beanstalk limits the total
 * size of environment properties, and the SIDs are ~750 bytes. The first interactive reply after a
 * restart pays for one extra request.
 */
const { loadTemplateSids, PREFIX } = require('./templates');

const OK_TTL_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const MAX_PAGES = 10;

let cache = null; // { sids, at, ok }

function credentials(env) {
  if (env.TWILIO_API_KEY && env.TWILIO_API_SECRET) return [env.TWILIO_API_KEY, env.TWILIO_API_SECRET];
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) return [env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN];
  return null;
}

/** All rally_wa_v1_* templates in the account, by name. Follows Twilio's paging links. */
async function lookupByName({ env, fetchImpl }) {
  const creds = credentials(env);
  if (!creds) throw new Error('no Twilio credentials');
  const auth = `Basic ${Buffer.from(`${creds[0]}:${creds[1]}`).toString('base64')}`;
  const sids = {};
  let url = 'https://content.twilio.com/v1/Content?PageSize=100';
  for (let page = 0; url && page < MAX_PAGES; page += 1) {
    const res = await fetchImpl(url, { headers: { Authorization: auth } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    for (const c of body.contents || []) {
      if (typeof c.friendly_name === 'string' && c.friendly_name.startsWith(PREFIX) && c.sid) sids[c.friendly_name] = c.sid;
    }
    url = body.meta?.next_page_url || null;
  }
  return sids;
}

/** @returns {Promise<Record<string,string>>} never throws; {} means "send plain text" */
async function getTemplateSids({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const fromEnv = loadTemplateSids(env.WHATSAPP_TEMPLATES);
  if (Object.keys(fromEnv).length > 0) return fromEnv;

  // Never reach for the network in tests unless one is injected
  if (env.NODE_ENV === 'test' && fetchImpl === globalThis.fetch) return {};

  if (cache && now - cache.at < (cache.ok ? OK_TTL_MS : RETRY_MS)) return cache.sids;
  try {
    cache = { sids: await lookupByName({ env, fetchImpl }), at: now, ok: true };
  } catch (error) {
    console.warn(`⚠️ WhatsApp bot: could not look up message templates (${error.message}); sending plain text for now`);
    cache = { sids: {}, at: now, ok: false };
  }
  return cache.sids;
}

const resetTemplateCache = () => {
  cache = null;
};

module.exports = { getTemplateSids, resetTemplateCache };
