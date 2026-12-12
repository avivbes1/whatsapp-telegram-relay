'use strict';
/**
 * format.js — convert a Telegram message to WhatsApp-friendly text.
 *
 * - Entities: bold/italic/strike/code -> WhatsApp markers; text links -> "text (url)".
 * - Buttons: inline keyboard rendered as numbered options (reply "1" -> click).
 * - Media (phase 1): a one-line placeholder so nothing disappears silently.
 * - Length: split into <=4096-char chunks on whitespace boundaries.
 *
 * No network, no model — pure string work, unit-testable with plain objects.
 */

const WA_MAX = 4096;

/** Map Telegram entities onto WhatsApp inline markers. */
function tgEntitiesToWa(text, entities) {
  const s = String(text == null ? '' : text);
  if (!entities || !entities.length) return s;
  const inserts = [];
  for (const e of entities) {
    const cls = e.className || (e.constructor && e.constructor.name) || '';
    const off = Number(e.offset) || 0;
    const end = off + (Number(e.length) || 0);
    let mark = null;
    if (/Bold/.test(cls)) mark = '*';
    else if (/Italic/.test(cls)) mark = '_';
    else if (/Strike/.test(cls)) mark = '~';
    else if (/Pre|Code/.test(cls)) mark = '```';
    if (mark) {
      inserts.push({ pos: off, str: mark, open: true });
      inserts.push({ pos: end, str: mark, open: false });
    }
    if (/TextUrl/.test(cls) && e.url) {
      inserts.push({ pos: end, str: ` (${e.url})`, open: false });
    }
  }
  if (!inserts.length) return s;
  // At the same position, emit closing markers before opening ones.
  inserts.sort((a, b) => a.pos - b.pos || (a.open === b.open ? 0 : a.open ? 1 : -1));
  let out = '';
  let prev = 0;
  for (const ins of inserts) {
    const p = Math.max(0, Math.min(ins.pos, s.length));
    out += s.slice(prev, p) + ins.str;
    prev = p;
  }
  out += s.slice(prev);
  return out;
}

/** One-line placeholder for media (phase 1 posts this so media isn't silent). */
function mediaPlaceholder(msg) {
  if (!msg) return null;
  const get = (k) => { try { return msg[k]; } catch (_) { return undefined; } };
  if (get('photo')) return '[photo]';
  if (get('sticker')) return '[sticker]';
  if (get('voice')) return '[voice note]';
  if (get('videoNote')) return '[video note]';
  if (get('video')) return '[video]';
  if (get('audio')) return '[audio]';
  if (get('gif')) return '[gif]';
  if (get('document')) {
    let name = null;
    try {
      const doc = msg.document;
      const attrs = (doc && doc.attributes) || [];
      const fn = attrs.find((a) => /filename/i.test(a.className || ''));
      name = fn && (fn.fileName || fn.file_name) ? (fn.fileName || fn.file_name) : null;
    } catch (_) {}
    return name ? `[document: ${name}]` : '[document]';
  }
  if (get('contact')) return '[contact]';
  if (get('poll')) return '[poll]';
  if (get('geo') || get('venue')) return '[location]';
  return null;
}

/**
 * Describe a message's media for phase-2 relay: whether it has media, which
 * listener endpoint to use (image vs document), a file extension, and a name.
 * Photos/stickers -> /send-image; everything else (voice, audio, video, docs,
 * gif) -> /send-document (the listener has no audio/video endpoint).
 */
function mediaDescriptor(msg) {
  if (!msg) return { hasMedia: false };
  const get = (k) => { try { return msg[k]; } catch (_) { return undefined; } };
  const docName = () => {
    try {
      const attrs = (msg.document && msg.document.attributes) || [];
      const fn = attrs.find((a) => /filename/i.test(a.className || ''));
      return fn && (fn.fileName || fn.file_name) ? (fn.fileName || fn.file_name) : null;
    } catch (_) { return null; }
  };
  if (get('photo')) return { hasMedia: true, sendVia: 'image', ext: 'jpg', filename: 'photo.jpg' };
  if (get('sticker')) return { hasMedia: true, sendVia: 'image', ext: 'webp', filename: 'sticker.webp' };
  if (get('voice')) return { hasMedia: true, sendVia: 'document', ext: 'ogg', filename: 'voice.ogg' };
  if (get('audio')) return { hasMedia: true, sendVia: 'document', ext: 'mp3', filename: docName() || 'audio.mp3' };
  if (get('videoNote')) return { hasMedia: true, sendVia: 'document', ext: 'mp4', filename: 'video-note.mp4' };
  if (get('gif')) return { hasMedia: true, sendVia: 'document', ext: 'mp4', filename: 'animation.mp4' };
  if (get('video')) return { hasMedia: true, sendVia: 'document', ext: 'mp4', filename: docName() || 'video.mp4' };
  if (get('document')) {
    const name = docName();
    const ext = name && name.includes('.') ? name.split('.').pop() : 'bin';
    return { hasMedia: true, sendVia: 'document', ext, filename: name || `document.${ext}` };
  }
  return { hasMedia: false };
}

/** The message's caption/text formatted for WhatsApp (no media placeholder). */
function captionOf(msg) {
  return tgEntitiesToWa((msg && (msg.message || msg.text)) || '', msg && msg.entities);
}

/** Extract inline-keyboard buttons as a flat, numbered list. */
function extractButtons(msg) {
  const out = [];
  let rows = null;
  try {
    const rm = msg && msg.replyMarkup;
    if (rm && Array.isArray(rm.rows)) rows = rm.rows;
  } catch (_) {}
  if (!rows) return out;
  let n = 0;
  rows.forEach((row, ri) => {
    const btns = (row && row.buttons) || [];
    btns.forEach((b, ci) => {
      n += 1;
      out.push({
        number: n,
        row: ri,
        col: ci,
        text: (b && b.text) || `button ${n}`,
        data: b && b.data ? b.data : null, // Buffer for callback buttons
        url: b && b.url ? b.url : null,
      });
    });
  });
  return out;
}

/** Render a Telegram message into the text we'd post to WhatsApp (phase 1). */
function renderTgMessage(msg) {
  const rawText = (msg && (msg.message || msg.text)) || '';
  let text = tgEntitiesToWa(rawText, msg && msg.entities);
  const placeholder = mediaPlaceholder(msg);
  const buttons = extractButtons(msg);

  const parts = [];
  if (text && text.trim()) parts.push(text);
  if (placeholder) parts.push(placeholder);
  if (buttons.length) {
    const lines = buttons.map((b) => `${b.number}) ${b.text}`);
    parts.push(`↳ reply with a number to choose:\n${lines.join('\n')}`);
  }
  return {
    text: parts.join('\n\n'),
    hasMedia: !!placeholder,
    placeholder,
    buttons,
    hasButtons: buttons.length > 0,
  };
}

/** Split a string into <=max chunks, preferring newline then space boundaries. */
function splitForWa(text, max = WA_MAX) {
  let s = String(text == null ? '' : text);
  if (s.length <= max) return s.length ? [s] : [''];
  const parts = [];
  while (s.length > max) {
    let cut = s.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = s.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max; // no good boundary — hard cut
    parts.push(s.slice(0, cut));
    s = s.slice(cut).replace(/^\s+/, '');
  }
  if (s.length) parts.push(s);
  return parts;
}

module.exports = { tgEntitiesToWa, mediaPlaceholder, mediaDescriptor, captionOf, extractButtons, renderTgMessage, splitForWa, WA_MAX };
