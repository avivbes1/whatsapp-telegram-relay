'use strict';
/**
 * config.js — load relay configuration.
 *
 * Secrets live ONLY in ~/.instinct-relay/relay.env (chmod 600), never in the
 * repo. This module reads that file, merges process.env over it (so tests and
 * one-off flags can override), applies repo defaults, and validates per the
 * active rollout stage. It NEVER logs a secret value.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SECRET_DIR = path.join(os.homedir(), '.instinct-relay');
const ENV_FILE = process.env.RELAY_ENV_FILE || path.join(SECRET_DIR, 'relay.env');
const SESSION_FILE = process.env.RELAY_SESSION_FILE || path.join(SECRET_DIR, 'session');
const DB_FILE = process.env.RELAY_DB_FILE || path.join(SECRET_DIR, 'relay.db');
const MEDIA_DIR = process.env.RELAY_MEDIA_DIR || path.join(SECRET_DIR, 'media');

/** Parse a KEY=VALUE env file. Ignores blanks and # comments. No shell parsing. */
function parseEnvFile(file) {
  const out = {};
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return out; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // Strip matching surrounding quotes if present.
    if (val.length >= 2 && ((val[0] === '"' && val.endsWith('"')) || (val[0] === "'" && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

const fileVars = parseEnvFile(ENV_FILE);
const get = (k, def) => (process.env[k] != null && process.env[k] !== '' ? process.env[k] : (fileVars[k] != null ? fileVars[k] : def));

const STAGES = ['observe', 'tg2wa', 'wa2tg', 'full'];
const stage = (get('RELAY_STAGE', 'observe') || 'observe').toLowerCase();

function normalizeUsername(u) {
  if (!u) return u;
  return u.startsWith('@') ? u : `@${u}`;
}

const config = {
  SECRET_DIR,
  ENV_FILE,
  SESSION_FILE,
  DB_FILE,
  MEDIA_DIR,

  telegram: {
    apiId: parseInt(get('TELEGRAM_API_ID', ''), 10),
    apiHash: get('TELEGRAM_API_HASH', ''),
    instinctUsername: normalizeUsername(get('INSTINCT_TG_USERNAME', '')),
  },

  whatsapp: {
    relayGroupJid: get('RELAY_GROUP_JID', ''),
    ownerPhone: String(get('OWNER_PHONE', '')).replace(/\D/g, ''),
    listenerHttp: get('LISTENER_HTTP', 'http://127.0.0.1:3001'),
  },

  server: {
    host: get('RELAY_HOST', '127.0.0.1'),
    port: parseInt(get('RELAY_PORT', '3003'), 10),
  },

  stage,
  stages: STAGES,
  // Direction switches derived from the stage.
  relayTgToWa: stage === 'tg2wa' || stage === 'full',
  relayWaToTg: stage === 'wa2tg' || stage === 'full',

  features: {
    media: get('RELAY_MEDIA', '0') === '1',
    typing: get('RELAY_TYPING', '0') === '1',
    receipts: get('RELAY_RECEIPTS', '0') === '1',
  },

  // Edit-settle tuning (Instinct may stream by editing a message).
  settle: {
    quietMs: parseInt(get('RELAY_SETTLE_QUIET_MS', '2500'), 10),
    maxMs: parseInt(get('RELAY_SETTLE_MAX_MS', '20000'), 10),
  },
  // Catch-up after downtime (Rule 9): capped window and count.
  catchup: {
    windowMs: parseInt(get('RELAY_CATCHUP_WINDOW_MS', String(24 * 60 * 60 * 1000)), 10),
    maxMessages: parseInt(get('RELAY_CATCHUP_MAX', '50'), 10),
  },
  // WhatsApp hard cap on a single text message we send out.
  waMaxChars: 4096,
};

/**
 * Validate what the active stage needs. Returns { ok, errors[] }. Never throws
 * and never includes a secret value in an error string.
 */
function validate(cfg = config) {
  const errors = [];
  if (!STAGES.includes(cfg.stage)) errors.push(`RELAY_STAGE must be one of ${STAGES.join('|')} (got "${cfg.stage}")`);
  if (!Number.isFinite(cfg.telegram.apiId) || cfg.telegram.apiId <= 0) errors.push('TELEGRAM_API_ID missing or not numeric');
  if (!cfg.telegram.apiHash) errors.push('TELEGRAM_API_HASH missing');
  if (!cfg.telegram.instinctUsername) errors.push('INSTINCT_TG_USERNAME missing');
  // WhatsApp side is only required once we relay to/from WhatsApp.
  if (cfg.relayTgToWa || cfg.relayWaToTg) {
    if (!cfg.whatsapp.relayGroupJid) errors.push('RELAY_GROUP_JID missing (needed once WhatsApp relay is on)');
  }
  if (cfg.relayWaToTg && !cfg.whatsapp.ownerPhone) {
    errors.push('OWNER_PHONE missing (needed to relay only my messages)');
  }
  return { ok: errors.length === 0, errors };
}

module.exports = { config, validate, parseEnvFile, normalizeUsername };
