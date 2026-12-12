'use strict';
/** TG->WA entity conversion, 4096 split, button rendering, media placeholders. */

const { tgEntitiesToWa, splitForWa, renderTgMessage, mediaPlaceholder } = require('../src/format');

module.exports = {
  async run() {
    const errors = [];

    // ── Entities -> WhatsApp markers ──
    {
      const bold = tgEntitiesToWa('Hello world', [{ className: 'MessageEntityBold', offset: 0, length: 5 }]);
      if (bold !== '*Hello* world') errors.push(`F1: bold -> "${bold}"`);

      const italic = tgEntitiesToWa('say hi now', [{ className: 'MessageEntityItalic', offset: 4, length: 2 }]);
      if (italic !== 'say _hi_ now') errors.push(`F1: italic -> "${italic}"`);

      const link = tgEntitiesToWa('see here ok', [{ className: 'MessageEntityTextUrl', offset: 4, length: 4, url: 'https://x.io' }]);
      if (link !== 'see here (https://x.io) ok') errors.push(`F1: text_url -> "${link}"`);

      const code = tgEntitiesToWa('run x now', [{ className: 'MessageEntityCode', offset: 4, length: 1 }]);
      if (code !== 'run ```x``` now') errors.push(`F1: code -> "${code}"`);
    }

    // ── 4096 split ──
    {
      const noSpaces = 'a'.repeat(5000);
      const parts = splitForWa(noSpaces, 4096);
      if (parts.length !== 2) errors.push(`F2: no-space 5000 should split into 2 (got ${parts.length})`);
      if (parts.some((p) => p.length > 4096)) errors.push('F2: a chunk exceeded 4096');
      if (parts.join('') !== noSpaces) errors.push('F2: hard-cut chunks must rejoin to original');

      const shortText = 'hi there';
      const one = splitForWa(shortText, 4096);
      if (one.length !== 1 || one[0] !== shortText) errors.push('F2: short text should be a single unchanged chunk');

      const withNewlines = ('line of text\n').repeat(400); // ~5200 chars
      const nlParts = splitForWa(withNewlines, 4096);
      if (nlParts.some((p) => p.length > 4096)) errors.push('F2: newline split produced an oversize chunk');
      if (nlParts.length < 2) errors.push('F2: long newline text should split');
    }

    // ── Buttons -> numbered options ──
    {
      const msg = { message: 'Approve this?', replyMarkup: { rows: [{ buttons: [{ text: 'Approve', data: Buffer.from('a') }, { text: 'Reject', data: Buffer.from('r') }] }] } };
      const r = renderTgMessage(msg);
      if (!r.hasButtons || r.buttons.length !== 2) errors.push(`F3: expected 2 buttons (got ${r.buttons.length})`);
      if (!/1\) Approve/.test(r.text) || !/2\) Reject/.test(r.text)) errors.push(`F3: numbered options missing: "${r.text}"`);
      if (r.buttons[0].number !== 1 || r.buttons[1].number !== 2) errors.push('F3: button numbering wrong');
    }

    // ── Media placeholders ──
    {
      if (mediaPlaceholder({ photo: {} }) !== '[photo]') errors.push('F4: photo placeholder');
      if (mediaPlaceholder({ voice: {} }) !== '[voice note]') errors.push('F4: voice placeholder');
      const doc = { document: { attributes: [{ className: 'DocumentAttributeFilename', fileName: 'report.pdf' }] } };
      if (mediaPlaceholder(doc) !== '[document: report.pdf]') errors.push(`F4: document placeholder -> "${mediaPlaceholder(doc)}"`);
      if (mediaPlaceholder({ message: 'plain text' }) !== null) errors.push('F4: plain text should have no placeholder');

      // A media message with no text still renders the placeholder (nothing silent).
      const r = renderTgMessage({ message: '', photo: {} });
      if (r.text !== '[photo]' || !r.hasMedia) errors.push(`F4: media-only render -> "${r.text}"`);
    }

    return errors.length === 0
      ? { pass: true, message: 'Entities, 4096 split, numbered buttons, and media placeholders all render correctly.' }
      : { pass: false, message: errors.join('\n         ') };
  },
};
