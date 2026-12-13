'use strict';
/** Fake Telegram + WhatsApp clients and a manual clock for deterministic tests. */

const os = require('os');
const path = require('path');
const { RelayStore } = require('../src/db');

function memStore() { return new RelayStore(':memory:'); }

/** Fake TelegramRelay: records sends/clicks, lets tests emit incoming messages. */
class FakeTg {
  constructor({ failSend = false, failReact = false, allowedReactions = null } = {}) {
    this.failSend = failSend;
    this.failReact = failReact;
    // When set, a Set of allowed (VS16-free) emoticons; an emoji outside it
    // throws UNSUPPORTED_REACTION, mirroring TelegramRelay.reactToInstinct.
    this.allowedReactions = allowedReactions;
    this.sent = [];
    this.clicks = [];
    this.reactions = [];
    this._onMsg = null;
    this._onEdit = null;
    this.since = [];
    this.connected = false;
  }
  async connect() { this.connected = true; }
  peerLabel() { return 'instinct(bot)'; }
  onMessage(h) { this._onMsg = h; }
  onEdit(h) { this._onEdit = h; }
  async sendToInstinct(text, { replyTo = null } = {}) {
    if (this.failSend) throw new Error('tg send boom');
    const id = 1000 + this.sent.length;
    this.sent.push({ text, id, replyTo });
    return id;
  }
  async sendFileToInstinct(filePath, caption, { replyTo = null } = {}) { if (this.failSend) throw new Error('tg file boom'); this.files = this.files || []; const id = 2000 + this.files.length; this.files.push({ filePath, caption, id, replyTo }); return id; }
  async reactToInstinct(msgId, emoji) {
    if (this.failReact) throw new Error('tg react boom');
    if (emoji && this.allowedReactions && !this.allowedReactions.has(emoji.replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, ''))) {
      const e = new Error(`"${emoji}" isn't an available Telegram reaction`); e.code = 'UNSUPPORTED_REACTION'; throw e;
    }
    this.reactions.push({ msgId, emoji });
    return true;
  }
  async clickButton(msgId, opts) { this.clicks.push({ msgId, opts }); return { ok: true }; }
  async downloadMedia(msg, outPath) { this.downloads = this.downloads || []; this.downloads.push({ id: msg.id, outPath }); return outPath; }
  async getMessagesSince() { return this.since; }
  async disconnect() { this.connected = false; }
  // test helpers
  emitMessage(msg) { if (this._onMsg) this._onMsg(msg); }
  emitEdit(msg) { if (this._onEdit) this._onEdit(msg); }
}

/** Fake WhatsAppOut: records text sends. */
class FakeWa {
  constructor({ failSend = false, reachable = true } = {}) {
    this.failSend = failSend;
    this.reachable = reachable;
    this.sent = [];
  }
  async sendText(text) {
    if (this.failSend) throw new Error('wa send boom');
    const msgId = `wa${this.sent.length}`;
    this.sent.push(text);
    return { ok: true, msgId };
  }
  async sendImage(filePath, caption) { if (this.failSend) throw new Error('wa image boom'); this.images = this.images || []; this.images.push({ filePath, caption }); return { ok: true, msgId: `img${this.images.length}` }; }
  async sendDocument(filePath, caption) { if (this.failSend) throw new Error('wa doc boom'); this.docs = this.docs || []; this.docs.push({ filePath, caption }); return { ok: true, msgId: `doc${this.docs.length}` }; }
  async listenerReachable() { return this.reachable; }
}

/** Settle that fires immediately — decouples relay logic from real timing. */
class ImmediateSettle {
  update(id, _text, cb) { cb(String(id)); }
  flushAll() {}
  has() { return false; }
  size() { return 0; }
}

/** Manual clock for SettleBuffer timer injection. */
class Clock {
  constructor() { this.t = 0; this.timers = []; this.seq = 1; }
  set(fn, ms) { const id = this.seq++; this.timers.push({ id, at: this.t + ms, fn }); return id; }
  clear(id) { this.timers = this.timers.filter((x) => x.id !== id); }
  now() { return this.t; }
  advance(ms) {
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t).sort((a, b) => a.at - b.at);
    this.timers = this.timers.filter((x) => x.at > this.t);
    for (const d of due) d.fn();
  }
}

/** Minimal config object matching the fields relay.js reads. */
function cfg({ stage = 'observe', ownerPhone = '972500001111', media = false } = {}) {
  return {
    stage,
    relayTgToWa: stage === 'tg2wa' || stage === 'full',
    relayWaToTg: stage === 'wa2tg' || stage === 'full',
    waMaxChars: 4096,
    MEDIA_DIR: path.join(os.tmpdir(), 'relay-test-media'),
    whatsapp: { ownerPhone, relayGroupJid: 'relay@g.us', listenerHttp: 'http://127.0.0.1:3001' },
    catchup: { windowMs: 24 * 60 * 60 * 1000, maxMessages: 50 },
    settle: { quietMs: 2500, maxMs: 20000 },
    features: { media, typing: false, receipts: false },
  };
}

/** Build a fake GramJS-ish message. */
function tgMsg({ id = 1, text = '', entities = null, replyMarkup = null, extra = {} } = {}) {
  return { id, message: text, entities, replyMarkup, chatId: 'instinct', senderId: 'instinct', date: Math.floor(Date.now() / 1000), ...extra };
}

module.exports = { memStore, FakeTg, FakeWa, ImmediateSettle, Clock, cfg, tgMsg };
