#!/usr/bin/env node
/**
 * Saves OPENAI_API_KEY into this project's .env without the key ever appearing on screen,
 * in your shell history or in a chat.
 *
 *   node scripts/set-openai-key.js
 *
 * Paste the key when asked (nothing is echoed) and press Enter. An existing OPENAI_API_KEY line
 * is replaced; everything else in .env is left as it is. .env is git-ignored.
 *
 * The same prompt saves a Google key for the event-coordinates backfill:
 *   node scripts/set-openai-key.js GOOGLE_MAPS_API_KEY
 */
const fs = require('fs');
const path = require('path');

const ENV_PATH = path.join(__dirname, '..', '.env');

const NAME = process.argv[2] || 'OPENAI_API_KEY';
const KEYS = {
  OPENAI_API_KEY: { label: 'OpenAI', looksRight: (k) => /^sk-[\w-]{20,}$/.test(k), hint: 'it starts with "sk-"' },
  GOOGLE_MAPS_API_KEY: { label: 'Google Maps', looksRight: (k) => /^AIza[\w-]{30,}$/.test(k), hint: 'it starts with "AIza"' },
};

function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Run this in a terminal (it needs to hide what you type).'));
      return;
    }
    process.stdout.write(prompt);
    let value = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const done = (fn, arg) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      process.stdout.write('\n');
      fn(arg);
    };
    const onData = (chunk) => {
      // a paste can arrive as one chunk with the Enter at the end
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(resolve, value.trim());
        if (ch === '\u0003') return done(reject, new Error('Cancelled'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
      return undefined;
    };
    process.stdin.on('data', onData);
  });
}

function writeKey(key) {
  const exists = fs.existsSync(ENV_PATH);
  const text = exists ? fs.readFileSync(ENV_PATH, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const line = `${NAME}=${key}`;
  const existing = new RegExp(`^${NAME}=.*$`, 'm');
  let next;
  if (existing.test(text)) {
    next = text.replace(existing, () => line);
  } else {
    next = text + (text && !text.endsWith('\n') ? eol : '') + line + eol;
  }
  fs.writeFileSync(ENV_PATH, next);
}

(async () => {
  try {
    const spec = KEYS[NAME];
    if (!spec) throw new Error(`Unknown key name. Use one of: ${Object.keys(KEYS).join(', ')}`);
    const key = await askHidden(`Paste your ${spec.label} API key (hidden), then press Enter: `);
    if (!spec.looksRight(key)) {
      console.error(`That does not look like a ${spec.label} key (${spec.hint}). Nothing was saved.`);
      process.exit(1);
    }
    writeKey(key);
    console.log(`Saved ${NAME} to ${ENV_PATH}.`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
})();
