/**
 * Twilio WhatsApp inbound webhook for the Rally events bot.
 *
 *   POST /api/whatsapp/webhook      (configure as "When a message comes in" on the sender)
 *
 * Twilio posts application/x-www-form-urlencoded (From, Body, ButtonPayload, Latitude, MediaUrl0, ...).
 * We acknowledge immediately with an empty TwiML response and send the reply(ies) afterwards through
 * the Messages API, from the number the person wrote to. That is what allows interactive replies
 * (lists, buttons): they are sent as Content templates, which a TwiML <Message> cannot carry. The
 * conversation itself lives in services/whatsappBot/engine.js.
 *
 * Security: every request must carry a valid X-Twilio-Signature, otherwise anybody who finds the
 * URL could drive the bot. Validation is only skipped when NODE_ENV === 'test'.
 */
const engine = require('../../services/whatsappBot/engine');
const { createSender } = require('../../services/whatsappBot/sender');
const { sendTyping } = require('../../services/whatsappBot/typing');
const { downloadMedia } = require('../../services/whatsappBot/media');

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

const xmlEscape = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** A TwiML document with one <Message> per reply. (Used by the older menu bot in flow.js; kept for its tests.) */
function toTwiml(replies) {
  const messages = replies.map((r) => `<Message>${xmlEscape(r)}</Message>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${messages}</Response>`;
}

/**
 * The exact URL Twilio signed. Behind a proxy / load balancer `req.host` is not the public host,
 * so prefer configuration: WHATSAPP_WEBHOOK_URL (full URL), else BASE_URL + the route path.
 */
function publicWebhookUrl(req) {
  if (process.env.WHATSAPP_WEBHOOK_URL) return process.env.WHATSAPP_WEBHOOK_URL;
  if (process.env.BASE_URL) return `${process.env.BASE_URL.replace(/\/+$/, '')}/api/whatsapp/webhook`;
  const proto = req.get('x-forwarded-proto') || req.protocol;
  const host = req.get('x-forwarded-host') || req.get('host');
  return `${proto}://${host}${req.originalUrl}`;
}

function isValidTwilioRequest(req) {
  if (process.env.NODE_ENV === 'test') return true;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const signature = req.get('x-twilio-signature');
  if (!authToken || !signature) return false;
  const twilio = require('twilio');
  return twilio.validateRequest(authToken, signature, publicWebhookUrl(req), req.body || {});
}

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));

/** Twilio's form fields -> the engine's message shape. */
function normalizeInbound(body) {
  return {
    from: body.From,
    to: body.To,
    // A quick-reply tap puts the button title in Body and ButtonText
    text: body.Body || body.ButtonText || body.ListTitle || '',
    buttonPayload: body.ButtonPayload || undefined,
    listId: body.ListId || undefined,
    latitude: num(body.Latitude),
    longitude: num(body.Longitude),
    address: body.Address || undefined,
    label: body.Label || undefined,
    numMedia: Number(body.NumMedia || 0) || 0,
    mediaUrl: body.MediaUrl0 || undefined,
    mediaType: body.MediaContentType0 || undefined,
    messageSid: body.MessageSid || body.SmsMessageSid || undefined,
  };
}

let twilioClient = null;
function getTwilioClient() {
  if (!twilioClient) twilioClient = require('twilio')(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  return twilioClient;
}

/** Tests replace this to avoid real Twilio / OpenAI calls. */
const defaultDepsFactory = (msg) => ({
  sender: createSender({ client: getTwilioClient(), from: msg.to, to: msg.from }),
  sendTyping,
  downloadMedia,
});
let depsFactory = defaultDepsFactory;
/** Pass nothing to restore the real one. */
function setDepsFactory(factory) {
  depsFactory = factory || defaultDepsFactory;
}

let lastJob = Promise.resolve();

const whatsappWebhook = (req, res) => {
  if (!isValidTwilioRequest(req)) {
    console.warn('⚠️ WhatsApp bot: rejected request with missing/invalid Twilio signature');
    return res.status(403).type('text/plain').send('Forbidden');
  }

  const body = req.body || {};
  if (!body.From) return res.status(400).type('text/plain').send('Missing From');

  // Twilio gets its answer first: everything below happens after the response
  res.status(200).type('text/xml').send(EMPTY_TWIML);

  if (process.env.WHATSAPP_DEBUG === 'on') {
    // Which interactive fields arrive for taps (field names only, no values)
    console.log(`[wa] inbound fields: ${Object.keys(body).filter((k) => !['From', 'To', 'Body', 'AccountSid'].includes(k)).join(', ')}`);
  }

  lastJob = Promise.resolve()
    .then(() => {
      const msg = normalizeInbound(body);
      return engine.handleInbound(msg, depsFactory(msg));
    })
    .catch((error) => console.error('❌ WhatsApp bot: could not process message:', error));
  return undefined;
};

module.exports = {
  whatsappWebhook,
  toTwiml,
  publicWebhookUrl,
  isValidTwilioRequest,
  normalizeInbound,
  setDepsFactory,
  /** Resolves when the most recent message has been fully handled. For tests. */
  whenIdle: () => lastJob,
};
