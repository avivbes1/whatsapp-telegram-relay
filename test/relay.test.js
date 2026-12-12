'use strict';
/** Relay orchestration: observe vs send, idempotency, Rule 4, buttons, failures. */

const { Relay } = require('../src/relay');
const { memStore, FakeTg, FakeWa, ImmediateSettle, cfg, tgMsg } = require('./fakes');

const silent = { log() {}, warn() {}, error() {} };
const OWNER = '972500001111';
// Let fire-and-forget async relays (TG->WA) finish; real edits are seconds apart.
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

    // ── Observe: post nothing in either direction ──
    {
      const { tg, wa, relay } = build('observe');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 1, text: 'hi from instinct' }));
      await relay.handleWaInbound({ msgId: 'w1', fromMe: false, senderPhone: OWNER, body: 'hi back', type: 'chat' });
      if (wa.sent.length !== 0) errors.push(`O1: observe must not post to WhatsApp (sent ${wa.sent.length})`);
      if (tg.sent.length !== 0) errors.push(`O1: observe must not send to Telegram (sent ${tg.sent.length})`);
      if (relay.counts.observed < 2) errors.push(`O1: both directions should be observed (got ${relay.counts.observed})`);
    }

    // ── Full TG->WA: sends, and is idempotent for the same message/text ──
    {
      const { tg, wa, relay } = build('full');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 7, text: 'first' })); await flush();
      tg.emitMessage(tgMsg({ id: 7, text: 'first' })); await flush();   // settle fires again, same text
      if (wa.sent.length !== 1) errors.push(`T1: duplicate same-text relay should send once (got ${wa.sent.length})`);
      tg.emitEdit(tgMsg({ id: 7, text: 'first (edited)' })); await flush(); // genuine later edit
      if (wa.sent.length !== 2) errors.push(`T1: a real later edit should post an update (got ${wa.sent.length})`);
    }

    // ── Full TG->WA: >4096 splits into multiple messages ──
    {
      const { tg, wa, relay } = build('full');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 8, text: 'a'.repeat(5000) })); await flush();
      if (wa.sent.length !== 2) errors.push(`T2: 5000-char message should split into 2 WA messages (got ${wa.sent.length})`);
      if (wa.sent.some((s) => s.length > 4096)) errors.push('T2: a WA chunk exceeded 4096');
    }

    // ── Full WA->TG: Rule 4 (fromMe / not-me skipped; mine relayed) ──
    {
      const { tg, relay } = build('full');
      await relay.start();
      const d1 = await relay.handleWaInbound({ msgId: 'a', fromMe: true, senderPhone: OWNER, body: 'x', type: 'chat' });
      const d2 = await relay.handleWaInbound({ msgId: 'b', fromMe: false, senderPhone: '972509999999', body: 'y', type: 'chat' });
      const d3 = await relay.handleWaInbound({ msgId: 'c', fromMe: false, senderPhone: OWNER, body: 'relay me', type: 'chat' });
      if (d1 !== 'skip_fromme') errors.push(`R4: fromMe should skip (got ${d1})`);
      if (d2 !== 'skip_not_me') errors.push(`R4: non-me sender should skip (got ${d2})`);
      if (d3 !== 'sent') errors.push(`R4: my message should relay (got ${d3})`);
      if (tg.sent.length !== 1 || tg.sent[0].text !== 'relay me') errors.push('R4: only my message should reach Telegram');
      // Duplicate msgId is a no-op.
      const dup = await relay.handleWaInbound({ msgId: 'c', fromMe: false, senderPhone: OWNER, body: 'relay me', type: 'chat' });
      if (dup !== 'skip_dup') errors.push(`R4: duplicate WA msgId should skip (got ${dup})`);
      if (tg.sent.length !== 1) errors.push('R4: duplicate must not re-send to Telegram');
    }

    // ── Full: a numeric WA reply clicks Instinct's inline button ──
    {
      const { tg, wa, relay } = build('full');
      await relay.start();
      tg.emitMessage(tgMsg({ id: 9, text: 'Approve?', replyMarkup: { rows: [{ buttons: [{ text: 'Approve', data: Buffer.from('a') }, { text: 'Reject', data: Buffer.from('r') }] }] } })); await flush();
      if (wa.sent.length !== 1) errors.push('B1: buttoned message should post to WA');
      const d = await relay.handleWaInbound({ msgId: 'n1', fromMe: false, senderPhone: OWNER, body: '2', type: 'chat' });
      if (d !== 'sent') errors.push(`B1: numeric reply disposition (got ${d})`);
      if (tg.clicks.length !== 1) errors.push(`B1: should click one button (got ${tg.clicks.length})`);
      if (tg.sent.length !== 0) errors.push('B1: a button click must NOT also send text to Telegram');
      if (tg.clicks[0].opts.text !== 'Reject') errors.push(`B1: reply "2" should map to the 2nd button (got "${tg.clicks[0].opts.text}")`);
    }

    // ── Rule 8: a Telegram send failure posts a notice back into the group ──
    {
      const { tg, wa, relay } = build('full', { tg: { failSend: true } });
      await relay.start();
      const d = await relay.handleWaInbound({ msgId: 'f1', fromMe: false, senderPhone: OWNER, body: 'will fail', type: 'chat' });
      if (d !== 'failed') errors.push(`E1: failed send disposition (got ${d})`);
      if (!wa.sent.some((s) => /couldn't deliver/.test(s))) errors.push('E1: a failure notice should be posted into the WhatsApp group');
    }

    return errors.length === 0
      ? { pass: true, message: 'Observe posts nothing; TG->WA idempotent + splits; Rule 4 filter; button clicks; Rule 8 failure notice.' }
      : { pass: false, message: errors.join('\n         ') };
  },
};
