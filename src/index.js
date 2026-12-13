'use strict';
/**
 * index.js — instinct-relay service entry point.
 *
 * Binds ONLY to 127.0.0.1. Endpoints:
 *   GET  /health   -> relay + listener status (doctor.sh / ntfy consume this)
 *   POST /inbound  -> the WhatsApp listener forwards relay-group messages here
 *
 * Connects to Telegram (pinned to Instinct) and, per the rollout stage, relays
 * or just observes. A missing/revoked session leaves the service UP + degraded.
 */

const http = require('http');
const { config, validate } = require('./config');
const { RelayStore } = require('./db');
const { TelegramRelay } = require('./telegram');
const { WhatsAppOut } = require('./whatsappOut');
const { SettleBuffer } = require('./settle');
const { Relay } = require('./relay');

function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function main() {
  const v = validate(config);
  if (!v.ok) {
    console.error('[relay] config invalid — not starting:');
    for (const e of v.errors) console.error('  - ' + e);
    process.exit(1);
  }

  const store = new RelayStore(config.DB_FILE);
  const tg = new TelegramRelay(config);
  const wa = new WhatsAppOut(config);
  const settle = new SettleBuffer({ quietMs: config.settle.quietMs, maxMs: config.settle.maxMs });
  const relay = new Relay({ config, tg, wa, store, settle });

  const server = http.createServer(async (req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      if (req.method === 'GET' && req.url === '/health') {
        const h = relay.health();
        const listenerUp = await wa.listenerReachable();
        const ok = !relay.degraded && listenerUp;
        return json(200, { ok, listener: listenerUp ? 'reachable' : 'unreachable', ...h });
      }
      if (req.method === 'POST' && req.url === '/inbound') {
        let parsed;
        try { parsed = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(400, { ok: false, error: 'bad json' }); }
        // Defense in depth: only ever accept the pinned relay group.
        if (parsed.from && config.whatsapp.relayGroupJid && parsed.from !== config.whatsapp.relayGroupJid) {
          return json(403, { ok: false, error: 'not the relay group' });
        }
        // A reaction event (kind:'reaction') mirrors a WA reaction onto Telegram;
        // everything else is an ordinary inbound message.
        const disposition = parsed.kind === 'reaction'
          ? await relay.handleWaReaction(parsed)
          : await relay.handleWaInbound(parsed);
        return json(200, { ok: true, disposition });
      }
      return json(404, { ok: false, error: 'not found' });
    } catch (e) {
      return json(500, { ok: false, error: e.message });
    }
  });

  server.listen(config.server.port, config.server.host, () => {
    console.log(`[relay] listening on http://${config.server.host}:${config.server.port} (stage=${config.stage})`);
  });

  await relay.start();

  const shutdown = () => { try { settle.flushAll(); } catch (_) {} try { store.close(); } catch (_) {} try { tg.disconnect(); } catch (_) {} server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref?.(); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((e) => { console.error('[relay] fatal:', e && e.message ? e.message : e); process.exit(1); });
}

module.exports = { main };
