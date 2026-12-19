/**
 * Sends the bot's replies through Twilio's Messages API, from the number the person wrote to.
 *
 * A reply is a "spec": { kind: 'text', body } | { kind: 'buttons', body, buttons } | { kind: 'list', ... }.
 * Interactive specs go out as Content templates. If there is no template, or WhatsApp/Twilio
 * rejects the send, the same reply goes out as plain text: the person is never left with silence.
 */
const { renderWithTemplate, toPlainText } = require('./templates');
const { getTemplateSids } = require('./templateStore');
const { splitText } = require('./format');

let warnedNoTemplates = false;
const resetWarning = () => {
  warnedNoTemplates = false;
};

/**
 * @param {object} p
 * @param {{messages: {create: Function}}} p.client   a Twilio client
 * @param {string} p.from                              the number the person wrote to
 * @param {string} p.to                                the person
 * @param {Record<string,string>|(() => Promise<Record<string,string>>)} [p.sids]  template SIDs, or a way to get them
 */
function createSender({ client, from, to, sids = getTemplateSids }) {
  const resolveSids = async () => (typeof sids === 'function' ? sids() : sids);

  async function sendText(body) {
    for (const part of splitText(body)) {
      await client.messages.create({ from, to, body: part });
    }
  }

  async function send(spec) {
    if (spec.kind !== 'text') {
      const templates = await resolveSids();
      const rendered = renderWithTemplate(spec, templates);
      if (rendered) {
        try {
          await client.messages.create({ from, to, ...rendered });
          return;
        } catch (error) {
          console.warn(`⚠️ WhatsApp bot: interactive send failed (${error.code || error.message}), sending plain text`);
        }
      } else if (!warnedNoTemplates && Object.keys(templates).length === 0) {
        warnedNoTemplates = true;
        console.warn('⚠️ WhatsApp bot: no message templates found, so lists and buttons go out as plain text. Run "node scripts/whatsapp-templates.js".');
      }
    }
    await sendText(toPlainText(spec));
  }

  /** In order, one after the other, so the messages arrive in the order they were written. */
  async function sendAll(specs) {
    for (const spec of specs) await send(spec);
  }

  return { send, sendAll };
}

module.exports = { createSender, resetWarning };
