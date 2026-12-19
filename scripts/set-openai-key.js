#!/usr/bin/env node
/**
 * Saves OPENAI_API_KEY into this project's .env without the key ever appearing on screen,
 * in your shell history or in a chat.
 *
 *   node scripts/set-openai-key.js
 *
 * Paste the key when asked (nothing is echoed) and press Enter. An existing OPENAI_API_KEY line
 * is replaced; everything else in .env is left as it is. .env is git-ignored.
 */
const fs = require('fs');
const path = require('path');

const ENV_PATH = path.join(__dirname, '..', '.env');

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
  const line = `OPENAI_API_KEY=${key}`;
  let next;
  if (/^OPENAI_API_KEY=.*$/m.test(text)) {
    next = text.replace(/^OPENAI_API_KEY=.*$/m, () => line);
  } else {
    next = text + (text && !text.endsWith('\n') ? eol : '') + line + eol;
  }
  fs.writeFileSync(ENV_PATH, next);
}

(async () => {
  try {
    const key = await askHidden('Paste your OpenAI API key (hidden), then press Enter: ');
    if (!/^sk-[\w-]{20,}$/.test(key)) {
      console.error('That does not look like an OpenAI key (it starts with "sk-"). Nothing was saved.');
      process.exit(1);
    }
    writeKey(key);
    console.log(`Saved to ${ENV_PATH}. Next: node scripts/whatsapp-openai-check.js`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
})();
