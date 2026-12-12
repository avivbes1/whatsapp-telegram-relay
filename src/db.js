'use strict';
/**
 * db.js — relay state (SQLite via better-sqlite3).
 *
 * Two tables:
 *   message_map  — one row per relayed message, keyed by direction + source id.
 *                  UNIQUE(direction, src_id) is the idempotency guarantee: a
 *                  retry or restart that re-processes the same source message
 *                  finds the existing row and never sends a duplicate.
 *   relay_state  — small key/value store (e.g. last Telegram message id seen,
 *                  for catch-up after downtime).
 *
 * No message bodies are stored — only ids, a status, and a short text hash used
 * to detect edit-settle changes. Keeps the private chat off disk.
 */

const Database = require('better-sqlite3');
const crypto = require('crypto');

// direction values
const WA2TG = 'wa2tg';
const TG2WA = 'tg2wa';
// status values
const PENDING = 'pending';
const SENT = 'sent';
const FAILED = 'failed';
const PLACEHOLDER = 'placeholder'; // phase-1 media: a one-line marker was posted
const SKIPPED = 'skipped';         // not relayed (e.g. not from me); recorded for audit

function open(dbFile) {
  const db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_map (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      direction   TEXT NOT NULL,            -- 'wa2tg' | 'tg2wa'
      src_id      TEXT NOT NULL,            -- source message id (WA msgId or TG id)
      dest_id     TEXT,                     -- destination message id once sent
      status      TEXT NOT NULL,            -- pending|sent|failed|placeholder|skipped
      text_hash   TEXT,                     -- sha1 of relayed text (edit-settle dedupe)
      note        TEXT,                     -- short reason/diagnostic (no message body)
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_map_dir_src ON message_map (direction, src_id);
    CREATE INDEX IF NOT EXISTS ix_map_status ON message_map (status);

    CREATE TABLE IF NOT EXISTS relay_state (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

function hashText(text) {
  return crypto.createHash('sha1').update(String(text == null ? '' : text)).digest('hex');
}

class RelayStore {
  constructor(dbFile) {
    this.db = open(dbFile);
  }
  close() { try { this.db.close(); } catch (_) {} }

  /**
   * Claim a source message for relay. Returns { claimed:true, id } if this is
   * the first time we've seen (direction, srcId); otherwise { claimed:false,
   * existing } so the caller can skip a duplicate send. Atomic via the unique
   * index + INSERT OR IGNORE.
   */
  claim(direction, srcId, { status = PENDING, textHash = null, note = null } = {}) {
    const now = Date.now();
    const info = this.db.prepare(
      `INSERT OR IGNORE INTO message_map (direction, src_id, status, text_hash, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(direction, String(srcId), status, textHash, note, now, now);
    if (info.changes > 0) {
      return { claimed: true, id: info.lastInsertRowid };
    }
    const existing = this.get(direction, srcId);
    return { claimed: false, existing };
  }

  get(direction, srcId) {
    return this.db.prepare('SELECT * FROM message_map WHERE direction=? AND src_id=?').get(direction, String(srcId));
  }

  markSent(direction, srcId, destId, textHash = null) {
    this.db.prepare(
      `UPDATE message_map SET status=?, dest_id=?, text_hash=COALESCE(?, text_hash), updated_at=?
       WHERE direction=? AND src_id=?`
    ).run(SENT, destId == null ? null : String(destId), textHash, Date.now(), direction, String(srcId));
  }

  markStatus(direction, srcId, status, note = null) {
    this.db.prepare(
      `UPDATE message_map SET status=?, note=COALESCE(?, note), updated_at=? WHERE direction=? AND src_id=?`
    ).run(status, note, Date.now(), direction, String(srcId));
  }

  /** True if this exact text was already relayed for this source (edit-settle no-op). */
  alreadyRelayedSameText(direction, srcId, textHash) {
    const row = this.get(direction, srcId);
    return !!(row && row.status === SENT && row.text_hash === textHash);
  }

  getState(key, def = null) {
    const row = this.db.prepare('SELECT value FROM relay_state WHERE key=?').get(key);
    return row ? row.value : def;
  }
  setState(key, value) {
    this.db.prepare(
      `INSERT INTO relay_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
    ).run(key, value == null ? null : String(value), Date.now());
  }

  getLastTgId() {
    const v = this.getState('last_tg_msg_id');
    return v == null ? 0 : parseInt(v, 10) || 0;
  }
  /** Monotonic: never moves backwards. */
  setLastTgId(id) {
    const n = parseInt(id, 10) || 0;
    if (n > this.getLastTgId()) this.setState('last_tg_msg_id', String(n));
  }
}

module.exports = { RelayStore, hashText, WA2TG, TG2WA, PENDING, SENT, FAILED, PLACEHOLDER, SKIPPED };
