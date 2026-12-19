/**
 * Creates the Twilio Content templates the WhatsApp bot's lists and buttons are sent with, and
 * prints the WHATSAPP_TEMPLATES value to put in .env (and in Elastic Beanstalk's environment).
 *
 *   node scripts/whatsapp-templates.js --dry-run    show what would be created, change nothing
 *   node scripts/whatsapp-templates.js              create the missing ones in your Twilio account
 *
 * It creates 13 templates (list pickers with 1-10 items, quick replies with 1-3 buttons), named
 * rally_wa_v1_*. They are session-only message types, so they are not sent to WhatsApp for
 * approval and cost nothing to keep. Safe to re-run: templates that already exist (by name) are
 * reused, not created again.
 *
 * Uses TWILIO_API_KEY/TWILIO_API_SECRET if set, otherwise TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN.
 */
/* eslint-disable no-console */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { allTemplateDefs } = require('../src/services/whatsappBot/templates');

const CONTENT_URL = 'https://content.twilio.com/v1/Content';

function authHeader() {
  const env = process.env;
  const user = env.TWILIO_API_KEY && env.TWILIO_API_SECRET ? env.TWILIO_API_KEY : env.TWILIO_ACCOUNT_SID;
  const pass = env.TWILIO_API_KEY && env.TWILIO_API_SECRET ? env.TWILIO_API_SECRET : env.TWILIO_AUTH_TOKEN;
  if (!user || !pass) throw new Error('Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env first.');
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

/** Existing templates by name. Follows Twilio's paging links. */
async function listExisting(auth) {
  const found = {};
  let url = `${CONTENT_URL}?PageSize=100`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: auth } });
    if (!res.ok) throw new Error(`Listing templates failed (HTTP ${res.status}): ${await res.text()}`);
    const page = await res.json();
    for (const c of page.contents || []) found[c.friendly_name] = c.sid;
    url = page.meta?.next_page_url || null;
  }
  return found;
}

async function create(auth, def) {
  const res = await fetch(CONTENT_URL, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(def),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Creating ${def.friendly_name} failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
  return body.sid;
}

async function main() {
  const defs = allTemplateDefs();

  if (process.argv.includes('--dry-run')) {
    console.log(`Would create up to ${defs.length} templates:\n`);
    for (const d of defs) console.log(`  ${d.friendly_name}  (${Object.keys(d.variables).length} variables)`);
    console.log('\nExample body for the first one:\n');
    console.log(JSON.stringify(defs[2], null, 2));
    return;
  }

  const auth = authHeader();
  const existing = await listExisting(auth);
  const sids = {};
  for (const def of defs) {
    if (existing[def.friendly_name]) {
      sids[def.friendly_name] = existing[def.friendly_name];
      console.log(`  exists   ${def.friendly_name}`);
    } else {
      sids[def.friendly_name] = await create(auth, def);
      console.log(`  created  ${def.friendly_name}`);
    }
  }

  console.log('\nAdd this single line to .env (and to the Elastic Beanstalk environment variables):\n');
  console.log(`WHATSAPP_TEMPLATES='${JSON.stringify(sids)}'\n`);
}

main().catch((error) => {
  console.error(`\n${error.message}\n`);
  process.exit(1);
});
