'use strict';
/**
 * whatsappOut.js — send to WhatsApp through the listener's localhost endpoints.
 *
 * The WhatsApp listener owns the WhatsApp connection and exposes
 * /send-message, /send-image, /send-document on 127.0.0.1:3001. We POST to it;
 * we never open our own WhatsApp session. Phase 1 uses /send-message only.
 */

const http = require('http');
const { URL } = require('url');

function postJson(baseUrl, path, payload, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(path, baseUrl); } catch (e) { return reject(e); }
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = { raw: body }; }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(new Error(`${u.pathname} -> ${res.statusCode}: ${parsed && parsed.error ? parsed.error : body}`));
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(new Error(`${u.pathname} timeout`)); });
    req.write(data);
    req.end();
  });
}

class WhatsAppOut {
  constructor(config) {
    this.base = config.whatsapp.listenerHttp;
    this.jid = config.whatsapp.relayGroupJid;
  }

  /** Send a text message to the relay group. Returns { ok, msgId }. */
  async sendText(text, { to } = {}) {
    const res = await postJson(this.base, '/send-message', { to: to || this.jid, text: String(text) });
    return { ok: res && res.ok !== false, msgId: res && res.msgId ? res.msgId : null };
  }

  async sendImage(filePath, caption) {
    const res = await postJson(this.base, '/send-image', { jid: this.jid, filePath, caption });
    return { ok: res && res.ok !== false, msgId: res && res.msgId ? res.msgId : null };
  }

  async sendDocument(filePath, caption) {
    const res = await postJson(this.base, '/send-document', { jid: this.jid, filePath, caption });
    return { ok: res && res.ok !== false, msgId: res && res.msgId ? res.msgId : null };
  }

  /** Liveness check used before relaying / by /health. */
  async listenerReachable() {
    try {
      await new Promise((resolve, reject) => {
        const u = new URL('/health', this.base);
        const req = http.get({ hostname: u.hostname, port: u.port || 80, path: u.pathname, timeout: 5000 }, (res) => {
          res.resume();
          res.statusCode && res.statusCode < 500 ? resolve() : reject(new Error(`health ${res.statusCode}`));
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('health timeout')));
      });
      return true;
    } catch (_) {
      return false;
    }
  }
}

module.exports = { WhatsAppOut, postJson };
