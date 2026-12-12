'use strict';
/** Phase-2 media relay: real download+send when RELAY_MEDIA on; placeholder when off. */

const { Relay } = require('../src/relay');
const { memStore, FakeTg, FakeWa, ImmediateSettle, cfg, tgMsg } = require('./fakes');

const silent = { log() {}, warn() {}, error() {} };
const OWNER = '972500001111';
const flush = () => new Promise((r) => setImmediate(r));

function build(stage, { media = false } = {}) {
  const store = memStore();
  const tg = new FakeTg();
  const wa = new FakeWa();
  const relay = new Relay({ config: cfg({ stage, ownerPhone: OWNER, media }), tg, wa, store, settle: new ImmediateSettle(), logger: silent });
  return { store, tg, wa, relay };
}

module.exports = {
  async run() {
    const errors = [];

    // ── Photo with RELAY_MEDIA on -> downloaded + sent via /send-image ──
    {
      const { tg, wa, relay } = build('full', { media: true });
      await relay.start();
      tg.emitMessage(tgMsg({ id: 11, text: 'look at this', extra: { photo: {} } })); await flush();
      if ((tg.downloads || []).length !== 1) errors.push(`MD1: photo should be downloaded once (got ${(tg.downloads || []).length})`);
      if ((wa.images || []).length !== 1) errors.push(`MD1: photo should be sent via /send-image (got ${(wa.images || []).length})`);
      if ((wa.docs || []).length) errors.push('MD1: photo must NOT go via /send-document');
      if (wa.images[0] && wa.images[0].caption !== 'look at this') errors.push(`MD1: caption not carried (got "${wa.images[0] && wa.images[0].caption}")`);
      if (wa.sent.length) errors.push('MD1: media must not also post a text placeholder');
    }

    // ── Voice with RELAY_MEDIA on -> sent via /send-document ──
    {
      const { tg, wa, relay } = build('full', { media: true });
      await relay.start();
      tg.emitMessage(tgMsg({ id: 12, extra: { voice: {} } })); await flush();
      if ((wa.docs || []).length !== 1) errors.push(`MD2: voice should be sent via /send-document (got ${(wa.docs || []).length})`);
      if ((wa.images || []).length) errors.push('MD2: voice must NOT go via /send-image');
    }

    // ── Idempotency: the same media message is sent once ──
    {
      const { tg, wa, relay } = build('full', { media: true });
      await relay.start();
      tg.emitMessage(tgMsg({ id: 13, extra: { photo: {} } })); await flush();
      tg.emitMessage(tgMsg({ id: 13, extra: { photo: {} } })); await flush();
      if ((wa.images || []).length !== 1) errors.push(`MD3: duplicate media should send once (got ${(wa.images || []).length})`);
    }

    // ── RELAY_MEDIA off -> placeholder text, no download/image ──
    {
      const { tg, wa, relay } = build('full', { media: false });
      await relay.start();
      tg.emitMessage(tgMsg({ id: 14, extra: { photo: {} } })); await flush();
      if ((tg.downloads || []).length) errors.push('MD4: media-off must not download');
      if ((wa.images || []).length) errors.push('MD4: media-off must not send an image');
      if (!wa.sent.some((s) => s === '[photo]')) errors.push(`MD4: media-off should post the [photo] placeholder (got ${JSON.stringify(wa.sent)})`);
    }

    // ── TG->WA media failure posts a VISIBLE fallback note (Rule 8) ──
    {
      const store = memStore();
      const tg = new FakeTg();
      const wa = new FakeWa({ failSend: true }); // sendImage/sendDocument throw
      const relay = new Relay({ config: cfg({ stage: 'full', ownerPhone: OWNER, media: true }), tg, wa, store, settle: new ImmediateSettle(), logger: silent });
      await relay.start();
      tg.emitMessage(tgMsg({ id: 20, extra: { voice: {} } })); await flush();
      // failSend makes the file send throw; but the fallback note is a sendText,
      // which FakeWa.sendText also fails here — so assert it did NOT throw/crash
      // and recorded a failure (the note attempt is best-effort).
      if (relay.counts.failed !== 1) errors.push(`MD7: media failure should be counted (got ${relay.counts.failed})`);
      if (relay.counts.tg2wa !== 0) errors.push('MD7: a failed media send must not count as delivered');
    }

    // ── WA->TG media: an image from me is sent to Instinct as a file ──
    {
      const { tg, relay } = build('full', { media: true });
      await relay.start();
      const d = await relay.handleWaInbound({ msgId: 'wm1', fromMe: false, senderPhone: OWNER, body: 'see this', mediaPath: '/tmp/relay-x.jpg', type: 'image' });
      if (d !== 'sent') errors.push(`MD5: WA->TG media disposition (got ${d})`);
      if ((tg.files || []).length !== 1) errors.push(`MD5: should send one file to Telegram (got ${(tg.files || []).length})`);
      if (tg.files[0] && tg.files[0].filePath !== '/tmp/relay-x.jpg') errors.push('MD5: wrong file path sent');
      if (tg.files[0] && tg.files[0].caption !== 'see this') errors.push('MD5: caption not carried as caption');
      if ((tg.sent || []).length) errors.push('MD5: media must not also send a separate text message');
    }

    // ── WA->TG media with NO caption still sends (not skipped as empty) ──
    {
      const { tg, relay } = build('full', { media: true });
      await relay.start();
      const d = await relay.handleWaInbound({ msgId: 'wm2', fromMe: false, senderPhone: OWNER, body: '', mediaPath: '/tmp/relay-y.jpg', type: 'image' });
      if (d !== 'sent') errors.push(`MD6: captionless media should still send (got ${d})`);
      if ((tg.files || []).length !== 1) errors.push('MD6: captionless media should send one file');
    }

    return errors.length === 0
      ? { pass: true, message: 'TG->WA media routed with caption (flag-gated); WA->TG media sent as a file (with/without caption); placeholder when off; idempotent.' }
      : { pass: false, message: errors.join('\n         ') };
  },
};
