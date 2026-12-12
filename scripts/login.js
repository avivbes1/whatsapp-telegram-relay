'use strict';
/**
 * login.js — interactive Telegram (MTProto user) login.
 *
 * Run this YOURSELF in a terminal:  cd ~/instinct-relay && npm run login
 * It prompts for your phone number, the Telegram login code, and (if set) your
 * 2FA password — read from THIS terminal's stdin, never from the chat. On
 * success it writes the session string to ~/.instinct-relay/session (mode 600).
 *
 * The session string is a full-account credential: it is printed nowhere and is
 * the only secret this script produces.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { config, validate } = require('../src/config');

/** Prompt on the controlling terminal. `hidden` mutes echo for secrets. */
function prompt(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const onData = (char) => {
        const s = String(char);
        if (s === '\n' || s === '\r' || s === '') process.stdin.removeListener('data', onData);
        else readline.clearLine(process.stdout, 0) && readline.cursorTo(process.stdout, 0) && process.stdout.write(question);
      };
      // Mute by overriding the output write for the muted span.
      rl._writeToOutput = (str) => { if (str.includes('\n')) process.stdout.write('\n'); };
    }
    rl.question(question, (ans) => { rl.close(); resolve(ans.trim()); });
  });
}

async function runLogin() {
  // Only the Telegram app credentials are required to log in.
  if (!Number.isFinite(config.telegram.apiId) || config.telegram.apiId <= 0 || !config.telegram.apiHash) {
    console.error('✖ TELEGRAM_API_ID / TELEGRAM_API_HASH not set in', config.ENV_FILE);
    process.exit(1);
  }

  const existing = (() => { try { return fs.readFileSync(config.SESSION_FILE, 'utf8').trim(); } catch (_) { return ''; } })();
  const session = new StringSession(existing || '');
  const client = new TelegramClient(session, config.telegram.apiId, config.telegram.apiHash, { connectionRetries: 5 });
  try { client.setLogLevel('error'); } catch (_) {}

  console.log('\nTelegram login — enter details at the prompts (nothing is sent to the chat).\n');
  await client.start({
    phoneNumber: async () => prompt('Phone number (e.g. +9725...): '),
    phoneCode: async () => prompt('Login code Telegram just sent you: '),
    password: async () => prompt('2FA password (leave blank if none): ', { hidden: true }),
    onError: (err) => console.error('login error:', err && err.message ? err.message : err),
  });

  const me = await client.getMe();
  const sessionStr = client.session.save();

  fs.mkdirSync(config.SECRET_DIR, { recursive: true });
  fs.writeFileSync(config.SESSION_FILE, sessionStr, { mode: 0o600 });
  try { fs.chmodSync(config.SESSION_FILE, 0o600); } catch (_) {}

  console.log(`\n✓ Logged in as ${me.firstName || me.username || 'user'} (id hidden).`);
  console.log(`✓ Session saved to ${config.SESSION_FILE} (mode 600). The session string was NOT printed.`);

  // Confirm the Instinct peer resolves, so we fail here (not at runtime) if the
  // username is wrong. We do not print the resolved id.
  try {
    const peer = await client.getEntity(config.telegram.instinctUsername);
    console.log(`✓ Resolved ${config.telegram.instinctUsername} (${peer.bot ? 'bot' : 'user'}). Pinned target looks good.`);
  } catch (e) {
    console.warn(`⚠ Could not resolve ${config.telegram.instinctUsername}: ${e.message}. Check INSTINCT_TG_USERNAME.`);
  }

  await client.disconnect();
  process.exit(0);
}

if (require.main === module) {
  runLogin().catch((e) => { console.error('fatal:', e && e.message ? e.message : e); process.exit(1); });
}

module.exports = { runLogin };
