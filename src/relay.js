'use strict';
/**
 * relay.js — the relay brain. No AI, no model, no timers that wake a model.
 *
 * Telegram -> WhatsApp: debounce edits (settle), render, split, send (or, in
 *   observe stage, just log). Idempotent via message_map (direction tg2wa).
 * WhatsApp -> Telegram: only my messages (Rule 4), ignore fromMe/others; a bare
 *   number maps to an inline-button click on Instinct's last buttoned message.
 *   Idempotent via message_map (direction wa2tg).
 *
 * Stages: observe (log only), tg2wa, wa2tg, full. Failures to deliver a WA
 * message to Telegram post a short notice back into the group (Rule 8). A
 * missing/revoked Telegram session leaves the relay UP but degraded.
 */

const fs = require('fs');
const path = require('path');
const { WA2TG, TG2WA, PENDING, SENT, FAILED, SKIPPED, PLACEHOLDER, hashText } = require('./db');
const { renderTgMessage, splitForWa, mediaDescriptor, captionOf, mediaPlaceholder } = require('./format');
const { NotLoggedInError } = require('./telegram');

function last9(p) { return String(p || '').replace(/\D/g, '').slice(-9); }
function preview(s, n = 80) { return String(s || '').replace(/\s+/g, ' ').slice(0, n); }

class Relay {
  constructor({ config, tg, wa, store, settle, logger = console }) {
    this.config = config;
    this.tg = tg;
    this.wa = wa;
    this.store = store;
    this.settle = settle;
    this.logger = logger;

    this.degraded = false;
    this.lastError = null;
    this.counts = { tg2wa: 0, wa2tg: 0, skipped: 0, failed: 0, observed: 0, reactions: 0 };

    this._latestTg = new Map();  // tgId -> latest message object (for settle re-render)
    this._editCount = new Map(); // tgId -> number of updates seen
    this._lastButtons = null;    // { tgMsgId, buttons } from Instinct's last buttoned msg
    this._reconnectTimer = null;
    if (config.MEDIA_DIR) { try { fs.mkdirSync(config.MEDIA_DIR, { recursive: true }); } catch (_) {} }
  }

  async start() {
    try {
      await this.tg.connect();
      this.degraded = false;
      this.lastError = null;
      this.logger.log(`[relay] Telegram connected, pinned to ${this.tg.peerLabel()} — stage=${this.config.stage}`);
      this._wireTelegram();
      await this._catchUp();
    } catch (e) {
      if (e instanceof NotLoggedInError) {
        this._enterDegraded(e.message);
      } else {
        this._enterDegraded(`telegram connect failed: ${e.message}`);
      }
    }
    return this;
  }

  _enterDegraded(reason) {
    this.degraded = true;
    this.lastError = reason;
    this.logger.warn(`[relay] DEGRADED: ${reason} — staying up, will retry.`);
    if (!this._reconnectTimer) {
      this._reconnectTimer = setInterval(() => this._tryReconnect(), 60000);
      if (this._reconnectTimer.unref) this._reconnectTimer.unref();
    }
  }

  async _tryReconnect() {
    if (!this.degraded) return;
    try {
      await this.tg.connect();
      this.degraded = false;
      this.lastError = null;
      clearInterval(this._reconnectTimer);
      this._reconnectTimer = null;
      this.logger.log('[relay] reconnected to Telegram — leaving degraded state.');
      this._wireTelegram();
      await this._catchUp();
    } catch (e) {
      // Stay degraded, quietly. Logged once already.
    }
  }

  _wireTelegram() {
    this.tg.onMessage((msg) => this._onTgChange(msg));
    this.tg.onEdit((msg) => this._onTgChange(msg));
  }

  _onTgChange(msg) {
    const id = String(msg.id);
    this._latestTg.set(id, msg);
    this._editCount.set(id, (this._editCount.get(id) || 0) + 1);
    const rendered = renderTgMessage(msg);
    // Use the rendered text only for settle timing; re-render at fire time.
    this.settle.update(id, rendered.text, (key) => this._relayTgFinal(key));
  }

  async _relayTgFinal(id) {
    const msg = this._latestTg.get(id);
    if (!msg) return;
    const rendered = renderTgMessage(msg);
    const textHash = hashText(rendered.text);
    const edits = this._editCount.get(id) || 1;

    // Remember buttons so a WA numeric reply can click them (Rule: approvals).
    if (rendered.hasButtons) this._lastButtons = { tgMsgId: Number(id), buttons: rendered.buttons };

    // Idempotency: first time we claim; repeats are either settled-again (same
    // text -> skip) or a genuine later edit (different text -> post an update).
    const claim = this.store.claim(TG2WA, id, { textHash, note: `edits=${edits}` });
    if (!claim.claimed) {
      const row = claim.existing;
      if (!row) return;
      if (row.status === PENDING) return;                              // another call is in-flight (race)
      if (row.status === SENT && row.text_hash === textHash) return;   // same text already relayed
      // SENT with a different hash, FAILED, or SKIPPED(observe) -> fall through to (re)send the update.
    }

    const flags = `media=${rendered.hasMedia ? rendered.placeholder : 'no'} buttons=${rendered.hasButtons ? rendered.buttons.length : 0} edits=${edits} len=${rendered.text.length}`;

    if (!this.config.relayTgToWa) {
      // OBSERVE: log what we WOULD post; post nothing.
      this.counts.observed += 1;
      this.store.markStatus(TG2WA, id, SKIPPED, 'observe');
      this.logger.log(`[relay][observe] TG→WA would post | ${flags} | "${preview(rendered.text)}"`);
      this.store.setLastTgId(id);
      return;
    }

    try {
      // Phase-2 media: download from Telegram and send the real file (not a
      // placeholder) via the listener's /send-image or /send-document. Gated by
      // RELAY_MEDIA; when off, media falls through to the placeholder text path.
      const desc = mediaDescriptor(msg);
      if (desc.hasMedia && this.config.features.media) {
        const caption = captionOf(msg);
        const outPath = path.join(this.config.MEDIA_DIR, `${id}.${desc.ext || 'bin'}`);
        try {
          let destId = null;
          try {
            await this.tg.downloadMedia(msg, outPath);
            const r = desc.sendVia === 'image'
              ? await this.wa.sendImage(outPath, caption)
              : await this.wa.sendDocument(outPath, caption);
            if (!r.ok) throw new Error('listener returned not-ok');
            destId = r.msgId || null;
          } finally {
            try { fs.unlinkSync(outPath); } catch (_) {}
          }
          this.store.markSent(TG2WA, id, destId, textHash);
          this.counts.tg2wa += 1;
          this.store.setLastTgId(id);
          this.logger.log(`[relay] TG→WA sent media via ${desc.sendVia} | ${flags}`);
          return;
        } catch (mediaErr) {
          // The file itself couldn't be delivered (e.g. listener rejected the
          // type). WhatsApp text still works, so post a VISIBLE note instead of
          // dropping it silently (Rule 8), then advance so we don't loop.
          this.counts.failed += 1;
          this.store.markStatus(TG2WA, id, FAILED, mediaErr.message);
          const label = mediaPlaceholder(msg) || 'a file';
          const note = `📎 Instinct sent ${label}${caption ? ` — "${caption.slice(0, 120)}"` : ''}, but it couldn't be delivered here (${mediaErr.message.slice(0, 100)}). Check Telegram.`;
          try { await this.wa.sendText(note); } catch (_) {}
          this.store.setLastTgId(id);
          this.logger.error(`[relay] TG→WA media FAILED (posted fallback note): ${mediaErr.message}`);
          return;
        }
      }

      const chunks = splitForWa(rendered.text, this.config.waMaxChars);
      let lastDest = null;
      for (const chunk of chunks) {
        const r = await this.wa.sendText(chunk);
        if (!r.ok) throw new Error('listener returned not-ok');
        lastDest = r.msgId || lastDest;
      }
      this.store.markSent(TG2WA, id, lastDest, textHash);
      this.counts.tg2wa += 1;
      this.store.setLastTgId(id);
      this.logger.log(`[relay] TG→WA sent | ${flags}`);
    } catch (e) {
      this.counts.failed += 1;
      this.store.markStatus(TG2WA, id, FAILED, e.message);
      // Can't post a notice here — WhatsApp IS the failing channel. Health/doctor
      // surface it instead.
      this.logger.error(`[relay] TG→WA FAILED: ${e.message}`);
    }
  }

  /**
   * Handle an inbound WhatsApp message forwarded by the listener. `m` carries
   * { msgId, fromMe, senderPhone, senderLid, body, type }. Returns a short
   * disposition string (useful for tests / the /inbound response).
   */
  async handleWaInbound(m) {
    // Rule 4: ignore the bot's own posts (incl. our own relayed output -> no loop).
    if (m.fromMe) { this.counts.skipped += 1; this.logger.log('[relay] WA→TG skip: fromMe'); return 'skip_fromme'; }

    // Rule 4: only messages whose sender resolves to my number.
    const mine = last9(m.senderPhone) && last9(m.senderPhone) === last9(this.config.whatsapp.ownerPhone);
    if (!mine) {
      this.counts.skipped += 1;
      this.logger.log(`[relay] WA→TG skip: sender not me (lid=${m.senderLid ? 'yes' : 'no'})`);
      return 'skip_not_me';
    }

    const body = (m.body || '').trim();
    const hasMedia = !!(m.mediaPath && this.config.features.media);
    if (!body && !hasMedia) { this.counts.skipped += 1; return 'skip_empty'; }

    // Reply threading: if this WhatsApp message quotes another, send it on
    // Telegram as a reply to the mapped Telegram message. Unmapped quote (e.g.
    // a pre-relay message, or a split message's earlier chunk) -> send normally.
    let replyTo = null;
    if (m.quotedStanza) {
      try { replyTo = this.store.tgIdForWaStanza(m.quotedStanza); } catch (_) { replyTo = null; }
    }

    // Idempotency: one relay per WhatsApp message id.
    const srcId = m.msgId || `${m.senderPhone}:${m.timestamp}`;
    const claim = this.store.claim(WA2TG, srcId, { note: m.type || 'chat' });
    if (!claim.claimed) { this.logger.log('[relay] WA→TG skip: duplicate'); return 'skip_dup'; }

    // A bare number maps to Instinct's last inline button (approvals).
    const numMatch = body.match(/^(\d{1,2})$/);
    const buttonChoice = numMatch && this._lastButtons
      ? this._lastButtons.buttons.find((b) => b.number === parseInt(numMatch[1], 10))
      : null;

    if (!this.config.relayWaToTg) {
      // OBSERVE: log; post nothing.
      this.counts.observed += 1;
      this.store.markStatus(WA2TG, srcId, SKIPPED, 'observe');
      this.logger.log(`[relay][observe] WA→TG would send${hasMedia ? ' [media]' : ''}${buttonChoice ? ` (click "${buttonChoice.text}")` : ''} | "${preview(body)}"`);
      return 'observe';
    }

    try {
      let destId = null;
      if (hasMedia) {
        // WA→TG media: send the archived file (the listener downloaded it and
        // passed the local path); any text is the caption.
        destId = await this.tg.sendFileToInstinct(m.mediaPath, body, { replyTo });
        this.logger.log(`[relay] WA→TG sent media (${m.type || 'file'})${replyTo ? ` reply→tg#${replyTo}` : ''}`);
      } else if (buttonChoice) {
        await this.tg.clickButton(this._lastButtons.tgMsgId, { index: buttonChoice.number - 1, text: buttonChoice.text });
        this.logger.log(`[relay] WA→TG clicked button "${buttonChoice.text}"`);
      } else {
        destId = await this.tg.sendToInstinct(body, { replyTo });
        if (replyTo) this.logger.log(`[relay] WA→TG reply→tg#${replyTo}`);
      }
      this.store.markSent(WA2TG, srcId, destId);
      this.counts.wa2tg += 1;
      return 'sent';
    } catch (e) {
      this.counts.failed += 1;
      this.store.markStatus(WA2TG, srcId, FAILED, e.message);
      // Rule 8: tell me in the group that it didn't get through.
      try { await this.wa.sendText(`⚠️ couldn't deliver that to Instinct: ${e.message}`); } catch (_) {}
      this.logger.error(`[relay] WA→TG FAILED: ${e.message}`);
      return 'failed';
    }
  }

  /**
   * Handle a WhatsApp reaction forwarded by the listener. `m` carries
   * { stanza, emoji, fromMe, senderPhone, senderLid }. An empty emoji clears the
   * reaction. Mirrors the relay's reaction onto the mapped Telegram message.
   */
  async handleWaReaction(m) {
    // Rule 4: only my reactions. (Reactions I place on the listener's own posts
    // still arrive as my reaction, so don't gate on fromMe of the target.)
    const mine = last9(m.senderPhone) && last9(m.senderPhone) === last9(this.config.whatsapp.ownerPhone);
    if (!mine) {
      this.counts.skipped += 1;
      this.logger.log(`[relay] reaction skip: sender not me (lid=${m.senderLid ? 'yes' : 'no'})`);
      return 'skip_not_me';
    }
    if (!m.stanza) { this.counts.skipped += 1; return 'skip_no_target'; }

    if (!this.config.relayWaToTg) {
      this.counts.observed += 1;
      this.logger.log(`[relay][observe] reaction ${m.emoji || '(removed)'} would relay to Telegram`);
      return 'observe';
    }

    const tgId = this.store.tgIdForWaStanza(m.stanza);
    if (!tgId) {
      // Reacted on a message we have no Telegram mapping for (pre-relay, or a
      // split message's earlier chunk). Nothing to mirror; log and move on.
      this.counts.skipped += 1;
      this.logger.log('[relay] reaction skip: no Telegram mapping for target');
      return 'skip_unmapped';
    }

    try {
      await this.tg.reactToInstinct(tgId, m.emoji || '');
      this.counts.reactions += 1;
      this.logger.log(`[relay] WA→TG reaction ${m.emoji || '(removed)'} on tg#${tgId}`);
      return 'reacted';
    } catch (e) {
      // Not a system failure: Telegram simply has no such reaction. Tell me once,
      // gently, and don't inflate the failure count.
      if (e.code === 'UNSUPPORTED_REACTION') {
        this.logger.log(`[relay] reaction ${m.emoji} not an available Telegram reaction`);
        try { await this.wa.sendText(`ℹ️ ${m.emoji} isn't one of Telegram's reactions, so Instinct won't see it. Telegram only allows a fixed set (👍 ❤ 🔥 😁 …).`); } catch (_) {}
        return 'react_unsupported';
      }
      this.counts.failed += 1;
      // Rule 8: make a real failure visible — but only when adding a reaction
      // (clearing one failing quietly isn't worth a group notice).
      if (m.emoji) {
        try { await this.wa.sendText(`⚠️ couldn't relay your ${m.emoji} reaction to Instinct: ${e.message}`); } catch (_) {}
      }
      this.logger.error(`[relay] WA→TG reaction FAILED: ${e.message}`);
      return 'react_failed';
    }
  }

  /** Rule 9: on (re)connect, relay anything from Instinct newer than last seen. */
  async _catchUp() {
    try {
      const minId = this.store.getLastTgId();
      const minDateMs = Date.now() - this.config.catchup.windowMs;
      const msgs = await this.tg.getMessagesSince(minId, { limit: this.config.catchup.maxMessages, minDateMs });
      if (!msgs.length) return;
      this.logger.log(`[relay] catch-up: ${msgs.length} message(s) since id ${minId}`);
      for (const msg of msgs) {
        this._latestTg.set(String(msg.id), msg);
        this._editCount.set(String(msg.id), 1);
        await this._relayTgFinal(String(msg.id));
      }
    } catch (e) {
      this.logger.warn(`[relay] catch-up skipped: ${e.message}`);
    }
  }

  health() {
    return {
      stage: this.config.stage,
      telegram: this.degraded ? 'degraded' : 'connected',
      pinned: this.degraded ? null : this.tg.peerLabel(),
      relayTgToWa: this.config.relayTgToWa,
      relayWaToTg: this.config.relayWaToTg,
      counts: this.counts,
      pendingSettle: this.settle.size(),
      lastError: this.lastError,
    };
  }
}

module.exports = { Relay, last9 };
