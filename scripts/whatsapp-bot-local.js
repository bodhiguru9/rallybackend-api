/**
 * Run ONLY the WhatsApp events bot on your machine, for testing with the Twilio sandbox.
 * With OPENAI_API_KEY in .env, typed messages are understood by OpenAI (and voice notes are
 * transcribed); without it the built-in parser handles what it can. Taps always work.
 *
 * Do not use `npm run dev` for this: that starts the whole backend including the reminder cron,
 * which would send real reminders to real players if .env points at the live database.
 *
 * This reads events from the database in .env and writes only to `whatsappBotSessions`.
 *
 *   1. ngrok http 3055
 *   2. node scripts/whatsapp-bot-local.js      (in a second terminal)
 *   3. paste the URL it prints into Twilio's sandbox "When a message comes in" field
 */
/* eslint-disable no-console */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const { connectDB, closeDB } = require('../src/config/database');

const PORT = 3055;

async function findNgrokUrl() {
  try {
    const res = await fetch('http://127.0.0.1:4040/api/tunnels');
    const { tunnels = [] } = await res.json();
    const tunnel = tunnels.find(
      (t) => t.public_url.startsWith('https://') && String(t.config?.addr || '').endsWith(`:${PORT}`)
    );
    return tunnel ? tunnel.public_url : null;
  } catch {
    return null;
  }
}

async function main() {
  if (process.env.NODE_ENV === 'test') {
    throw new Error('NODE_ENV is "test", which turns off signature checks. Unset it first.');
  }

  const base = await findNgrokUrl();
  if (!base) {
    throw new Error(`ngrok isn't running for port ${PORT}. In another terminal run:  ngrok http ${PORT}`);
  }
  process.env.WHATSAPP_WEBHOOK_URL = `${base}/api/whatsapp/webhook`;
  process.env.WHATSAPP_DEBUG = process.env.WHATSAPP_DEBUG || 'on';

  await connectDB();

  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    res.on('finish', () => {
      console.log(`${new Date().toLocaleTimeString()}  ${JSON.stringify(req.body?.Body ?? '')}  ->  ${res.statusCode}`);
      if (res.statusCode === 403) {
        console.log('   Signature check failed. The URL in Twilio must match the one above exactly, and');
        console.log('   TWILIO_AUTH_TOKEN in .env must belong to the Twilio account you are logged into.');
      }
    });
    next();
  });
  app.use('/api/whatsapp', require('../src/routes/whatsappBot.routes'));

  const server = app.listen(PORT, () => {
    const sid = process.env.TWILIO_ACCOUNT_SID || '';
    const ai = !!process.env.OPENAI_API_KEY;
    const templates = Object.keys(require('../src/services/whatsappBot/templates').loadTemplateSids()).length;
    console.log('\nWhatsApp events bot is running.');
    console.log(`  Typed messages: ${ai ? 'OpenAI understands them' : 'built-in parser only (add OPENAI_API_KEY to .env for OpenAI and voice notes)'}`);
    console.log(`  Lists and buttons: ${templates > 0 ? `${templates} templates from WHATSAPP_TEMPLATES` : 'templates are looked up in your Twilio account on first use; if none exist yet they go out as plain text (create them with "node scripts/whatsapp-templates.js")'}`);
    console.log('  Timings and the fields Twilio sends for taps are printed below (WHATSAPP_DEBUG).');
    console.log('\nTo test through the sandbox directly, paste into Sandbox settings -> "When a message comes in" (POST):\n');
    console.log(`   ${process.env.WHATSAPP_WEBHOOK_URL}\n`);
    if (sid) console.log(`Your .env uses the Twilio account ending in ...${sid.slice(-4)}`);
    if (!process.env.TWILIO_AUTH_TOKEN) console.log('WARNING: TWILIO_AUTH_TOKEN is missing, every message will be rejected.');
    console.log('Messages will show up below. Ctrl+C to stop.\n');
  });

  process.on('SIGINT', async () => {
    server.close();
    await closeDB();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error(`\n${error.message}\n`);
  process.exit(1);
});
