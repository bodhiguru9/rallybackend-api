/**
 * Twilio Content templates for the WhatsApp bot's interactive messages (list pickers and
 * quick-reply buttons), and how a reply is turned into one.
 *
 * Why templates at all: WhatsApp interactive messages are sent through Twilio's Content API, as a
 * ContentSid plus ContentVariables. A template has a FIXED number of list items / buttons, so there
 * is one template per size (list picker with 1..10 items, quick replies with 1..3 buttons). Every
 * visible piece of text is a variable, so one template serves every reply of that size.
 *
 * Both types are session-only (the person messaged us in the last 24 hours), so they are not
 * submitted to WhatsApp for approval. scripts/whatsapp-templates.js creates them once; their SIDs
 * go into the WHATSAPP_TEMPLATES environment variable. Without it the bot still works: replies
 * fall back to plain text (see sender.js).
 *
 * Limits (Twilio docs, twilio/list-picker and twilio/quick-reply): list body 1024, item title 24,
 * item description 72, 10 items; quick-reply body 1024, button title 20, and only 3 buttons for an
 * unapproved in-session WhatsApp message.
 */
const { truncate } = require('./format');

const PREFIX = 'rally_wa_v1';
const LIST_MAX_ITEMS = 10;
const BUTTONS_MAX = 3;
const LIMITS = { body: 1024, listButton: 20, itemTitle: 24, itemDescription: 72, buttonTitle: 20, id: 200 };

const listTemplateName = (n) => `${PREFIX}_list_${n}`;
const buttonsTemplateName = (n) => `${PREFIX}_qr_${n}`;

/** Variable layout: list = {1 body, 2 button, then (title, description, id) per item}. */
function buildListTemplate(n) {
  const variables = { 1: 'Body text', 2: 'Choose' };
  const items = [];
  for (let i = 0; i < n; i += 1) {
    const base = 3 + i * 3;
    variables[base] = `Item ${i + 1}`;
    variables[base + 1] = `Details ${i + 1}`;
    variables[base + 2] = `id_${i + 1}`;
    items.push({ item: `{{${base}}}`, description: `{{${base + 1}}}`, id: `{{${base + 2}}}` });
  }
  return {
    friendly_name: listTemplateName(n),
    language: 'en',
    variables,
    types: {
      'twilio/text': { body: '{{1}}' },
      'twilio/list-picker': { body: '{{1}}', button: '{{2}}', items },
    },
  };
}

/** Variable layout: quick replies = {1 body, then (title, id) per button}. */
function buildButtonsTemplate(n) {
  const variables = { 1: 'Body text' };
  const actions = [];
  for (let i = 0; i < n; i += 1) {
    const base = 2 + i * 2;
    variables[base] = `Button ${i + 1}`;
    variables[base + 1] = `id_${i + 1}`;
    actions.push({ title: `{{${base}}}`, id: `{{${base + 1}}}` });
  }
  return {
    friendly_name: buttonsTemplateName(n),
    language: 'en',
    variables,
    types: {
      'twilio/text': { body: '{{1}}' },
      'twilio/quick-reply': { body: '{{1}}', actions },
    },
  };
}

/** All 13 templates the bot needs. */
function allTemplateDefs() {
  const defs = [];
  for (let n = 1; n <= LIST_MAX_ITEMS; n += 1) defs.push(buildListTemplate(n));
  for (let n = 1; n <= BUTTONS_MAX; n += 1) defs.push(buildButtonsTemplate(n));
  return defs;
}

/**
 * WHATSAPP_TEMPLATES = {"rally_wa_v1_list_3":"HX...", ...}. Anything unreadable means "no templates".
 * One layer of surrounding quotes is tolerated, because the line printed by the setup script has them
 * and pasting it into a hosting dashboard often keeps them.
 */
function loadTemplateSids(raw = process.env.WHATSAPP_TEMPLATES) {
  if (!raw) return {};
  let text = String(raw).trim();
  const wrapped = text.match(/^(['"])(\{[\s\S]*\})\1$/);
  if (wrapped) text = wrapped[2];
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Fit a reply to what WhatsApp accepts. Longer text is cut rather than rejected, because a
 * rejected message means the person gets nothing.
 */
function normalizeSpec(spec) {
  if (spec.kind === 'buttons') {
    return {
      kind: 'buttons',
      body: truncate(spec.body, LIMITS.body),
      buttons: spec.buttons.slice(0, BUTTONS_MAX).map((b) => ({
        title: truncate(b.title, LIMITS.buttonTitle),
        id: String(b.id).slice(0, LIMITS.id),
      })),
    };
  }
  if (spec.kind === 'list') {
    return {
      kind: 'list',
      body: truncate(spec.body, LIMITS.body),
      button: truncate(spec.button || 'Choose', LIMITS.listButton),
      items: spec.items.slice(0, LIST_MAX_ITEMS).map((it) => ({
        title: truncate(it.title, LIMITS.itemTitle),
        description: truncate(it.description || '·', LIMITS.itemDescription),
        id: String(it.id).slice(0, LIMITS.id),
      })),
    };
  }
  return spec;
}

/**
 * The Twilio message parameters for an interactive reply, or null when it cannot be sent as one
 * (a plain text reply, no templates configured, or this size has no template).
 */
function renderWithTemplate(spec, sids) {
  if (spec.kind === 'list') {
    const s = normalizeSpec(spec);
    const sid = sids[listTemplateName(s.items.length)];
    if (!sid || s.items.length === 0) return null;
    const vars = { 1: s.body, 2: s.button };
    s.items.forEach((it, i) => {
      const base = 3 + i * 3;
      vars[base] = it.title;
      vars[base + 1] = it.description;
      vars[base + 2] = it.id;
    });
    return { contentSid: sid, contentVariables: JSON.stringify(vars) };
  }
  if (spec.kind === 'buttons') {
    const s = normalizeSpec(spec);
    const sid = sids[buttonsTemplateName(s.buttons.length)];
    if (!sid || s.buttons.length === 0) return null;
    const vars = { 1: s.body };
    s.buttons.forEach((b, i) => {
      const base = 2 + i * 2;
      vars[base] = b.title;
      vars[base + 1] = b.id;
    });
    return { contentSid: sid, contentVariables: JSON.stringify(vars) };
  }
  return null;
}

/** The same reply as plain text, for when a template is missing or WhatsApp rejects it. */
function toPlainText(spec) {
  if (spec.kind === 'buttons') {
    const s = normalizeSpec(spec);
    return `${s.body}\n\nReply with: ${s.buttons.map((b) => `*${b.title}*`).join(' · ')}`;
  }
  if (spec.kind === 'list') {
    const s = normalizeSpec(spec);
    const lines = s.items.map((it) => `• *${it.title}* · ${it.description}`);
    return `${s.body}\n\n${lines.join('\n')}\n\nReply with the name of one.`;
  }
  return spec.body;
}

module.exports = {
  PREFIX,
  LIMITS,
  LIST_MAX_ITEMS,
  BUTTONS_MAX,
  listTemplateName,
  buttonsTemplateName,
  buildListTemplate,
  buildButtonsTemplate,
  allTemplateDefs,
  loadTemplateSids,
  normalizeSpec,
  renderWithTemplate,
  toPlainText,
};
