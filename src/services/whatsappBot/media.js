/**
 * Downloads a WhatsApp voice note from Twilio so it can be transcribed.
 *
 * The URL is always requested with the Twilio account's basic auth: Twilio's docs do not say
 * whether media downloads need it, and sending it is harmless when they do not. Only Twilio hosts
 * are fetched, and the size is capped, because the URL comes from an inbound request.
 */
const MAX_BYTES = 8 * 1024 * 1024; // WhatsApp media is limited to 16 MB; a voice note is far smaller
const TIMEOUT_MS = 10000;

function isTwilioUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'twilio.com' || u.hostname.endsWith('.twilio.com'));
  } catch {
    return false;
  }
}

/** @returns {Promise<Buffer>} */
async function downloadMedia(url, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  if (!isTwilioUrl(url)) throw new Error('Media URL is not a Twilio URL');
  const headers = {};
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) {
    headers.Authorization = `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`Media download failed (HTTP ${res.status})`);
    const declared = Number(res.headers.get('content-length'));
    if (declared > MAX_BYTES) throw new Error('Media is too large');
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_BYTES) throw new Error('Media is too large');
    return buffer;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { downloadMedia, isTwilioUrl, MAX_BYTES };
