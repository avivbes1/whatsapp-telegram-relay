'use strict';
/**
 * settle.js — debounce Telegram message edits before posting to WhatsApp.
 *
 * Instinct may stream a reply by editing one message repeatedly. We hold a
 * message until its text has been stable for `quietMs`, or until `maxMs` since
 * we first saw it (whichever comes first), then fire onSettle(id, text) once.
 *
 * Injectable timers (setTimer/clearTimer) so tests can drive it deterministically
 * without real time.
 */

class SettleBuffer {
  constructor({ quietMs = 2500, maxMs = 20000, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now } = {}) {
    this.quietMs = quietMs;
    this.maxMs = maxMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.pending = new Map(); // id -> { text, firstSeen, quietTimer, maxTimer, onSettle }
  }

  /**
   * Record the current text for `id`. Resets the quiet timer. Fires onSettle
   * once the text is stable (quietMs) or maxMs elapses. Calling with the same
   * text still resets quiet (an edit that doesn't change text is unusual but safe).
   */
  update(id, text, onSettle) {
    const key = String(id);
    let entry = this.pending.get(key);
    if (!entry) {
      entry = { text, firstSeen: this.now(), quietTimer: null, maxTimer: null, onSettle };
      this.pending.set(key, entry);
      entry.maxTimer = this.setTimer(() => this._fire(key), this.maxMs);
    } else {
      entry.text = text;
      entry.onSettle = onSettle || entry.onSettle;
      if (entry.quietTimer) this.clearTimer(entry.quietTimer);
    }
    entry.quietTimer = this.setTimer(() => this._fire(key), this.quietMs);
  }

  _fire(key) {
    const entry = this.pending.get(key);
    if (!entry) return;
    if (entry.quietTimer) this.clearTimer(entry.quietTimer);
    if (entry.maxTimer) this.clearTimer(entry.maxTimer);
    this.pending.delete(key);
    try { entry.onSettle(key, entry.text); } catch (_) { /* caller logs */ }
  }

  /** Force-fire everything (e.g. on shutdown). */
  flushAll() {
    for (const key of Array.from(this.pending.keys())) this._fire(key);
  }

  has(id) { return this.pending.has(String(id)); }
  size() { return this.pending.size; }
}

module.exports = { SettleBuffer };
