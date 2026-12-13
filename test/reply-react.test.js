'use strict';
/** Reply threading (WA reply -> TG reply) and reaction mirroring (WA -> TG). */

const { Relay } = require('../src/relay');
const { memStore, FakeTg, FakeWa, ImmediateSettle, cfg, tgMsg } = require('./fakes');
const { RelayStore, stanzaOf, TG2WA, WA2TG, hashText } = require('../src/db');
const { TelegramRelay } = require('../src/telegram');

const silent = { log() {}, warn() {}, error() {} };
const OWNER = '972500001111';
const flush = () => new Promise((r) => setImmediate(r));

function build(stage, opts = {}) {
  const store = memStore();
  const tg = new FakeTg(opts.tg || {});
  const wa = new FakeWa(opts.wa || {});
  const relay = new Relay({ config: cfg({ stage, ownerPhone: OWNER }), tg, wa, store, settle: new ImmediateSettle(), logger: silent });
  return { store, tg, wa, relay };
}

module.exports = {
  async run() {
    const errors = [];

    // ── stanzaOf: serialized id -> bare stanza; bare passes through ──
    {
      if (stanzaOf('true_grp@g.us_ABCDEF123') !== 'ABCDEF123') errors.push('S1: stanza from serialized id');
      if (stanzaOf('false_1555@c.us_XYZ_99887766') !== 'XYZ') errors.push('S1: stanza ignores trailing participant');
      if (stanzaOf('BAREID') !== 'BAREID') errors.push('S1: a bare stanza passes through');
      if (stanzaOf('') !== null || stanzaOf(null) !== null) errors.push('S1: empty/null -> null');
    }

    // ── tgIdForWaStanza: tg2wa -> src_id, wa2tg -> dest_id; only 'sent' ──
    {
      const store = new RelayStore(':memory:');
      try {
        // Instinct's message relayed to WA: tg id 7, WA stanza AAA.
        store.claim(TG2WA, '7', { textHash: hashText('x') });
        store.markSent(TG2WA, '7', 'true_grp@g.us_AAA', hashText('x'));
        if (store.tgIdForWaStanza('AAA') !== 7) errors.push('S2: tg2wa stanza should resolve to the TG source id');

        // My WA message relayed to TG: WA stanza BBB (src), tg id 1000 (dest).
        store.claim(WA2TG, 'false_grp@g.us_BBB', {});
        store.markSent(WA2TG, 'false_grp@g.us_BBB', 1000);
        if (store.tgIdForWaStanza('BBB') !== 1000) errors.push('S2: wa2tg stanza should resolve to the TG dest id');

        if (store.tgIdForWaStanza('NOPE') !== null) errors.push('S2: unknown stanza -> null');

        // A claimed-but-not-sent wa2tg row must not resolve (no real mapping yet).
        store.claim(WA2TG, 'false_grp@g.us_CCC', {});
        if (store.tgIdForWaStanza('CCC') !== null) errors.push('S2: pending (not sent) stanza -> null');
      } finally { store.close(); }
    }

    // ── Backfill: a pre-column DB gets wa_stanza added + populated on open ──
    {
      const Database = require('better-sqlite3');
      const os = require('os');
      const path = require('path');
      const fs = require('fs');
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mig-')), 'legacy.db');
      const raw = new Database(file);
      raw.exec(`CREATE TABLE message_map (id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT NOT NULL,
        src_id TEXT NOT NULL, dest_id TEXT, status TEXT NOT NULL, text_hash TEXT, note TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
      raw.prepare('INSERT INTO message_map (direction, src_id, dest_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?)')
        .run(TG2WA, '55', 'true_grp@g.us_OLD', 'sent', 1, 1);
      raw.close();
      const store = new RelayStore(file); // open() runs migrate() -> ADD COLUMN + backfill
      try {
        const cols = store.db.prepare('PRAGMA table_info(message_map)').all().map((c) => c.name);
        if (!cols.includes('wa_stanza')) errors.push('S3: wa_stanza column should be added on open');
        if (store.tgIdForWaStanza('OLD') !== 55) errors.push('S3: a pre-existing row should be backfilled and resolvable');
      } finally {
        store.close();
        try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch (_) {}
      }
    }

    // ── Reply: a WA reply to Instinct's message threads as a TG reply ──
    {
      const { tg, relay } = build('full');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 7, text: 'from instinct' })); await flush();  // tg2wa: dest stanza 'wa0'
      const d = await relay.handleWaInbound({ msgId: 'r1', fromMe: false, senderPhone: OWNER, body: 'my reply', type: 'chat', quotedStanza: 'wa0' });
      if (d !== 'sent') errors.push(`RP1: reply should relay (got ${d})`);
      const last = tg.sent[tg.sent.length - 1];
      if (!last || last.text !== 'my reply') errors.push('RP1: reply text should reach Telegram');
      if (!last || last.replyTo !== 7) errors.push(`RP1: reply should thread to the mapped TG id 7 (got ${last && last.replyTo})`);
    }

    // ── Reply to my own earlier WA message threads to that TG message ──
    {
      const { tg, relay } = build('full');
      await relay.start();
      await relay.handleWaInbound({ msgId: 'false_grp@g.us_m1', fromMe: false, senderPhone: OWNER, body: 'first', type: 'chat' }); // wa2tg dest 1000
      const d = await relay.handleWaInbound({ msgId: 'false_grp@g.us_m2', fromMe: false, senderPhone: OWNER, body: 'reply to my own', type: 'chat', quotedStanza: 'm1' });
      const last = tg.sent[tg.sent.length - 1];
      if (d !== 'sent' || !last || last.replyTo !== 1000) errors.push(`RP2: reply to my own msg should thread to its TG id 1000 (got ${last && last.replyTo})`);
    }

    // ── Reply quoting an unmapped message still sends (no replyTo) ──
    {
      const { tg, relay } = build('full');
      await relay.start();
      await relay.handleWaInbound({ msgId: 'u1', fromMe: false, senderPhone: OWNER, body: 'hi', type: 'chat', quotedStanza: 'ghost' });
      const last = tg.sent[tg.sent.length - 1];
      if (!last || last.replyTo !== null) errors.push(`RP3: unmapped quote should send with no replyTo (got ${last && last.replyTo})`);
    }

    // ── Reaction: my WA reaction mirrors onto the mapped TG message ──
    {
      const { tg, relay } = build('full');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 11, text: 'react target' })); await flush();  // tg2wa dest stanza 'wa0'
      const d = await relay.handleWaReaction({ stanza: 'wa0', emoji: '👍', senderPhone: OWNER });
      if (d !== 'reacted') errors.push(`RX1: my reaction should relay (got ${d})`);
      if (tg.reactions.length !== 1 || tg.reactions[0].msgId !== 11 || tg.reactions[0].emoji !== '👍') errors.push('RX1: reaction should hit TG msg 11 with 👍');
    }

    // ── Reaction: not-me skipped; unmapped target skipped ──
    {
      const { tg, relay } = build('full');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 12, text: 't' })); await flush();
      const notMe = await relay.handleWaReaction({ stanza: 'wa0', emoji: '👍', senderPhone: '972509999999' });
      if (notMe !== 'skip_not_me') errors.push(`RX2: someone else's reaction should skip (got ${notMe})`);
      const unmapped = await relay.handleWaReaction({ stanza: 'ghost', emoji: '👍', senderPhone: OWNER });
      if (unmapped !== 'skip_unmapped') errors.push(`RX2: reaction on an unmapped msg should skip (got ${unmapped})`);
      if (tg.reactions.length !== 0) errors.push('RX2: no reaction should reach Telegram');
    }

    // ── Reaction removal (empty emoji) clears on TG ──
    {
      const { tg, relay } = build('full');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 13, text: 't' })); await flush();
      const d = await relay.handleWaReaction({ stanza: 'wa0', emoji: '', senderPhone: OWNER });
      if (d !== 'reacted') errors.push(`RX3: a reaction removal should relay (got ${d})`);
      if (tg.reactions.length !== 1 || tg.reactions[0].emoji !== '') errors.push('RX3: removal should send an empty reaction');
    }

    // ── Rule 8: a rejected reaction posts a visible notice ──
    {
      const { tg, wa, relay } = build('full', { tg: { failReact: true } });
      await relay.start();
      tg.emitMessage(tgMsg({ id: 14, text: 't' })); await flush();
      const d = await relay.handleWaReaction({ stanza: 'wa0', emoji: '🎯', senderPhone: OWNER });
      if (d !== 'react_failed') errors.push(`RX4: a rejected reaction disposition (got ${d})`);
      if (!wa.sent.some((s) => /couldn't relay your/.test(s))) errors.push('RX4: a rejected reaction should post a notice');
    }

    // ── canonicalReaction: VS16 stripped + matched to Telegram's allowed set ──
    {
      const tg = new TelegramRelay({ telegram: {}, SESSION_FILE: '/nonexistent' }, silent);
      tg._allowedReactions = new Set(['❤', '👍', '🔥']); // Telegram's form: no VS16
      if (tg.canonicalReaction('❤️') !== '❤') errors.push('RX6: ❤️ (with VS16) should map to Telegram ❤');
      if (tg.canonicalReaction('👍') !== '👍') errors.push('RX6: 👍 should pass through');
      if (tg.canonicalReaction('🍕') !== null) errors.push('RX6: an emoji outside the set is unsupported (null)');
      if (tg.canonicalReaction('') !== null) errors.push('RX6: empty -> null');
      // Any skin tone maps to the base emoji Telegram offers.
      if (tg.canonicalReaction('👍🏽') !== '👍') errors.push('RX6: 👍🏽 (skin tone) should map to base 👍');
      if (tg.canonicalReaction('👍🏿') !== '👍') errors.push('RX6: 👍🏿 (skin tone) should map to base 👍');
      tg._allowedReactions = null; // uncached: best-effort strip, never reject
      if (tg.canonicalReaction('❤️') !== '❤') errors.push('RX6: uncached should still strip VS16');
      if (tg.canonicalReaction('👍🏼') !== '👍') errors.push('RX6: uncached should still strip skin tone');
    }

    // ── Unsupported emoji: a clear info note, not a scary failure ──
    {
      const { tg, wa, relay } = build('full', { tg: { allowedReactions: new Set(['👍', '❤']) } });
      await relay.start();
      tg.emitMessage(tgMsg({ id: 20, text: 't' })); await flush();
      const d = await relay.handleWaReaction({ stanza: 'wa0', emoji: '🥳', senderPhone: OWNER });
      if (d !== 'react_unsupported') errors.push(`RX7: an unsupported emoji disposition (got ${d})`);
      if (relay.counts.failed !== 0) errors.push('RX7: an unsupported reaction must not count as a failure');
      if (!wa.sent.some((s) => /isn't one of Telegram's reactions/.test(s))) errors.push('RX7: should post a clear info note');
      // A heart with VS16 is still delivered (normalized) — not "unsupported".
      const d2 = await relay.handleWaReaction({ stanza: 'wa0', emoji: '❤️', senderPhone: OWNER });
      if (d2 !== 'reacted') errors.push(`RX7: ❤️ should relay after VS16 normalization (got ${d2})`);
      // A skin-tone thumbs-up is delivered as the base 👍 — not "unsupported".
      const d3 = await relay.handleWaReaction({ stanza: 'wa0', emoji: '👍🏾', senderPhone: OWNER });
      if (d3 !== 'reacted') errors.push(`RX7: 👍🏾 should relay as base 👍 (got ${d3})`);
    }

    // ── Observe: reactions post nothing ──
    {
      const { tg, relay } = build('observe');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 15, text: 't' })); await flush();
      const d = await relay.handleWaReaction({ stanza: 'wa0', emoji: '👍', senderPhone: OWNER });
      if (d !== 'observe') errors.push(`RX5: observe reaction disposition (got ${d})`);
      if (tg.reactions.length !== 0) errors.push('RX5: observe must not react on Telegram');
    }

    return errors.length === 0
      ? { pass: true, message: 'stanza join key; reply threads both directions + unmapped fallback; reaction mirror/skip/removal/Rule-8/observe; VS16 normalization + unsupported-emoji info note.' }
      : { pass: false, message: errors.join('\n         ') };
  },
};
