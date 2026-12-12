'use strict';
/**
 * telegram.js — GramJS (MTProto user session) client, pinned to ONE peer.
 *
 * Rule 1: the session file grants full access to my Telegram account, so this
 * module pins to Instinct's peer at connect time and every send/read goes
 * through a guard that refuses any other peer. We never list dialogs or read
 * other chats: incoming events are server-side filtered to the pinned peer AND
 * re-checked in-handler.
 *
 * Rule 8: a missing/revoked session does not crash — connect() throws a typed
 * NotLoggedInError the caller handles by staying up in a degraded state.
 */

const fs = require('fs');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const { EditedMessage } = require('telegram/events/EditedMessage');

class NotLoggedInError extends Error {
  constructor(msg) { super(msg); this.name = 'NotLoggedInError'; }
}

function readSession(sessionFile) {
  try { return fs.readFileSync(sessionFile, 'utf8').trim(); } catch (_) { return ''; }
}

/** Normalize any peer-ish value (entity, id, bigint) to a comparable string. */
function idStr(v) {
  if (v == null) return '';
  if (typeof v === 'object' && v.value != null) return String(v.value); // big-integer
  if (typeof v === 'object' && v.id != null) return idStr(v.id);        // entity
  return String(v);
}

class TelegramRelay {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.client = null;
    this.peer = null;       // the pinned Instinct entity
    this.pinnedId = null;   // string form for comparisons
    this.me = null;
  }

  /** Connect using the saved session. Throws NotLoggedInError if not authorized. */
  async connect() {
    const sessionStr = readSession(this.config.SESSION_FILE);
    if (!sessionStr) throw new NotLoggedInError('no Telegram session file — run `npm run login`');
    const session = new StringSession(sessionStr);
    this.client = new TelegramClient(session, this.config.telegram.apiId, this.config.telegram.apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
    });
    // Quiet GramJS' own logger so no chat content lands in our logs.
    try { this.client.setLogLevel('error'); } catch (_) {}
    await this.client.connect();
    if (!(await this.client.isUserAuthorized())) {
      throw new NotLoggedInError('Telegram session present but not authorized (revoked?) — run `npm run login`');
    }
    this.me = await this.client.getMe();
    await this._pinPeer();
    return this;
  }

  /** Resolve the Instinct username to a peer exactly once and pin it. */
  async _pinPeer() {
    const username = this.config.telegram.instinctUsername;
    // Single ResolveUsername lookup — NOT a dialog list.
    this.peer = await this.client.getEntity(username);
    this.pinnedId = idStr(this.peer);
    if (!this.pinnedId) throw new Error(`could not resolve ${username} to a peer`);
    return this.peer;
  }

  /** Describe the pinned peer for a startup log (no ids/usernames leaked). */
  peerLabel() {
    const kind = this.peer && this.peer.bot ? 'bot' : 'user';
    return `instinct(${kind})`;
  }

  /** Guard: throw if an id does not match the pinned peer. */
  _assertPinned(someId, where) {
    if (idStr(someId) !== this.pinnedId) {
      throw new Error(`refused non-Instinct peer in ${where}`);
    }
  }

  /** Is this message from the pinned peer? (chat or sender matches.) */
  _isFromPinned(msg) {
    if (!msg) return false;
    return idStr(msg.chatId) === this.pinnedId || idStr(msg.senderId) === this.pinnedId;
  }

  /** Send text to Instinct and only Instinct. Returns the sent message id. */
  async sendToInstinct(text) {
    if (!this.client) throw new Error('not connected');
    this._assertPinned(this.peer, 'sendToInstinct');
    const sent = await this.client.sendMessage(this.peer, { message: String(text) });
    return sent && sent.id != null ? Number(sent.id) : null;
  }

  /** Send a local file to Instinct (and only Instinct) with an optional caption. */
  async sendFileToInstinct(filePath, caption) {
    if (!this.client) throw new Error('not connected');
    this._assertPinned(this.peer, 'sendFileToInstinct');
    const sent = await this.client.sendFile(this.peer, { file: filePath, caption: caption || undefined });
    return sent && sent.id != null ? Number(sent.id) : null;
  }

  /** Download media from a pinned-peer message to outPath. Returns outPath. */
  async downloadMedia(msg, outPath) {
    if (!this.client) throw new Error('not connected');
    if (!this._isFromPinned(msg)) throw new Error('refused media download from non-Instinct peer');
    await this.client.downloadMedia(msg, { outputFile: outPath });
    return outPath;
  }

  /** Click an inline button on one of Instinct's messages (approvals). */
  async clickButton(messageId, { index = undefined, text = undefined } = {}) {
    if (!this.client) throw new Error('not connected');
    // Operates only on a message in the pinned chat.
    const result = await this.client.invoke(new Api.messages.GetBotCallbackAnswer({
      peer: this.peer,
      msgId: Number(messageId),
      data: undefined, // GramJS fills from button when using click(); see relay.js mapping
    })).catch((e) => ({ error: e.message }));
    return result;
  }

  /**
   * Subscribe to NEW messages from the pinned peer. Server-side filtered to the
   * peer and re-checked in the handler. handler(msg) receives the GramJS message.
   */
  onMessage(handler) {
    const ev = new NewMessage({ incoming: true, fromUsers: [this.peer] });
    this.client.addEventHandler((update) => {
      const msg = update.message;
      if (!this._isFromPinned(msg)) return; // belt-and-suspenders
      try { handler(msg); } catch (e) { this.logger.error(`[TG] onMessage handler error: ${e.message}`); }
    }, ev);
  }

  /** Subscribe to EDITS of the pinned peer's messages (streaming/settle). */
  onEdit(handler) {
    // Use fromUsers (not chats): EditedMessage extends NewMessage and resolves
    // fromUsers cleanly, whereas a `chats:[entity]` filter fails to resolve here.
    const ev = new EditedMessage({ incoming: true, fromUsers: [this.peer] });
    this.client.addEventHandler((update) => {
      const msg = update.message;
      if (!this._isFromPinned(msg)) return;
      try { handler(msg); } catch (e) { this.logger.error(`[TG] onEdit handler error: ${e.message}`); }
    }, ev);
  }

  /**
   * Catch-up: fetch messages from the pinned peer with id > minId, capped. Only
   * ever reads the pinned chat. Returns messages oldest-first.
   */
  async getMessagesSince(minId, { limit, minDateMs } = {}) {
    if (!this.client) throw new Error('not connected');
    const opts = { limit: limit || 50 };
    if (minId) opts.minId = Number(minId);
    const msgs = await this.client.getMessages(this.peer, opts);
    let list = msgs.filter((m) => this._isFromPinned(m));
    if (minDateMs) list = list.filter((m) => (Number(m.date) * 1000) >= minDateMs);
    // GramJS returns newest-first; relay in chronological order.
    return list.reverse();
  }

  async disconnect() {
    try { await this.client?.disconnect(); } catch (_) {}
  }
}

module.exports = { TelegramRelay, NotLoggedInError, idStr };
