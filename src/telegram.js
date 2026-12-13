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

/** Thrown when an emoji isn't one of Telegram's available reactions. */
class UnsupportedReactionError extends Error {
  constructor(emoji) { super(`"${emoji}" isn't an available Telegram reaction`); this.name = 'UnsupportedReactionError'; this.code = 'UNSUPPORTED_REACTION'; }
}

/**
 * Telegram reaction emoticons are a fixed, tone-neutral set: no variation
 * selector (U+FE0F) and no skin-tone modifier (U+1F3FB–U+1F3FF). WhatsApp sends
 * both (e.g. ❤️ = U+2764 U+FE0F -> Telegram ❤ = U+2764; 👍🏽 = U+1F44D U+1F3FD ->
 * Telegram 👍 = U+1F44D). Strip both so any color/variant maps to the base. ZWJ
 * (U+200D) sequences are preserved — only the standalone modifiers are removed.
 */
function normalizeReactionEmoji(s) {
  return String(s == null ? '' : s).replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, '');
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
    await this._loadAllowedReactions();
    return this;
  }

  /**
   * Cache the emoticons Telegram offers as reactions (VS16-free). The pinned
   * bot chat inherits the default (all of them). If the fetch fails we leave the
   * cache null and fall back to best-effort normalization at react time.
   */
  async _loadAllowedReactions() {
    try {
      const res = await this.client.invoke(new Api.messages.GetAvailableReactions({ hash: 0 }));
      const set = new Set();
      for (const r of (res.reactions || [])) { if (!r.inactive && r.reaction) set.add(r.reaction); }
      this._allowedReactions = set.size ? set : null;
    } catch (_) {
      this._allowedReactions = null;
    }
  }

  /**
   * Map a WhatsApp reaction emoji to the exact emoticon Telegram accepts, or
   * null if it isn't an available reaction. Telegram emoticons carry no VS16, so
   * strip it and match against the cached set (best-effort strip when uncached).
   */
  canonicalReaction(emoji) {
    if (!emoji) return null;
    const normalized = normalizeReactionEmoji(emoji);
    if (!this._allowedReactions) return normalized || null;
    if (this._allowedReactions.has(normalized)) return normalized;
    if (this._allowedReactions.has(emoji)) return emoji;
    return null;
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

  /**
   * Send text to Instinct and only Instinct. Returns the sent message id.
   * `replyTo` (a Telegram message id) threads the send as a reply so a WhatsApp
   * reply preserves its quote relationship on Telegram.
   */
  async sendToInstinct(text, { replyTo = null } = {}) {
    if (!this.client) throw new Error('not connected');
    this._assertPinned(this.peer, 'sendToInstinct');
    const opts = { message: String(text) };
    if (replyTo) opts.replyTo = Number(replyTo);
    const sent = await this.client.sendMessage(this.peer, opts);
    return sent && sent.id != null ? Number(sent.id) : null;
  }

  /** Send a local file to Instinct (and only Instinct) with an optional caption. */
  async sendFileToInstinct(filePath, caption, { replyTo = null } = {}) {
    if (!this.client) throw new Error('not connected');
    this._assertPinned(this.peer, 'sendFileToInstinct');
    const opts = { file: filePath, caption: caption || undefined };
    if (replyTo) opts.replyTo = Number(replyTo);
    const sent = await this.client.sendFile(this.peer, opts);
    return sent && sent.id != null ? Number(sent.id) : null;
  }

  /**
   * React to one of Instinct's messages (and only Instinct's). An empty emoji
   * clears the reaction. Telegram may reject an emoji that isn't an allowed
   * reaction in the chat — that rejection propagates so the caller can surface
   * it (Rule 8).
   */
  async reactToInstinct(messageId, emoji) {
    if (!this.client) throw new Error('not connected');
    this._assertPinned(this.peer, 'reactToInstinct');
    let reaction = [];
    if (emoji) {
      const canon = this.canonicalReaction(emoji);
      if (!canon) throw new UnsupportedReactionError(emoji);
      reaction = [new Api.ReactionEmoji({ emoticon: canon })];
    }
    await this.client.invoke(new Api.messages.SendReaction({
      peer: this.peer,
      msgId: Number(messageId),
      reaction,
    }));
    return true;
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

module.exports = { TelegramRelay, NotLoggedInError, UnsupportedReactionError, normalizeReactionEmoji, idStr };
