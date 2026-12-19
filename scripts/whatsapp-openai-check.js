#!/usr/bin/env node
/**
 * Live check of the two OpenAI calls the WhatsApp bot makes, with the key from .env.
 * It touches no database and sends no WhatsApp message. Cost: a fraction of a cent.
 *
 *   node scripts/whatsapp-openai-check.js
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const llm = require('../src/services/whatsappBot/llm');

const wav = (seconds = 1, rate = 16000) => {
  const samples = seconds * rate;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  return buffer; // silence
};

(async () => {
  if (!llm.isEnabled()) {
    console.error('OPENAI_API_KEY is not set. Run: node scripts/set-openai-key.js');
    process.exit(1);
  }
  let failed = false;

  const model = process.env.WHATSAPP_AGENT_MODEL || 'gpt-6-luna';
  console.log(`1. Understanding a typed message (${model})`);
  for (const text of ['badminton near al barsha after 7 tomorrow', 'free padel this weekend', 'hi']) {
    const t0 = Date.now();
    const result = await llm.parseMessage({
      text, now: new Date(), sports: ['Badminton', 'Padel', 'Football', 'Cricket'], last: null,
    });
    const ms = Date.now() - t0;
    if (!result) failed = true;
    console.log(`   "${text}" -> ${ms} ms`, result ? JSON.stringify(result) : 'FAILED (see warning above)');
  }

  const tModel = process.env.WHATSAPP_TRANSCRIBE_MODEL || 'gpt-transcribe';
  console.log(`2. Voice-note transcription (${tModel}), 1 second of silence`);
  try {
    const t0 = Date.now();
    const text = await llm.transcribe({ buffer: wav(), mime: 'audio/wav' });
    console.log(`   accepted in ${Date.now() - t0} ms, text: ${JSON.stringify(text)} (empty is expected for silence)`);
  } catch (error) {
    failed = true;
    console.log(`   FAILED: ${error.message}`);
  }

  console.log(failed ? '\nSomething failed; send me the lines above.' : '\nAll good.');
  process.exit(failed ? 1 : 0);
})();
