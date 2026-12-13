'use strict';
/**
 * diag-reactions.js — one-off, read-only. Prints which reactions the pinned
 * Instinct peer allows, so we know why messages.SendReaction returns
 * REACTION_INVALID. Touches ONLY the pinned peer (Rule 1). Not wired anywhere.
 */

const { Api } = require('telegram');
const { config, validate } = require('../src/config');
const { TelegramRelay } = require('../src/telegram');

(async () => {
  const v = validate(config);
  if (!v.ok) { console.error('config invalid:', v.errors.join('; ')); process.exit(1); }
  const tg = new TelegramRelay(config, { log() {}, warn() {}, error() {} });
  await tg.connect();
  console.log('pinned:', tg.peerLabel());

  // Global list of free reactions Telegram offers.
  try {
    const avail = await tg.client.invoke(new Api.messages.GetAvailableReactions({ hash: 0 }));
    const list = (avail.reactions || []).filter((r) => !r.inactive).map((r) => r.reaction);
    console.log('GLOBAL available reactions:', list.length);
    console.log('  codepoints:', list.slice(0, 40).map((e) => [...e].map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase()).join('')).join(' '));
    console.log('  emojis:', list.join(' '));
  } catch (e) { console.log('GetAvailableReactions error:', e.message); }

  // The pinned peer's own policy (All / Some / None).
  try {
    const full = await tg.client.invoke(new Api.users.GetFullUser({ id: tg.peer }));
    const ar = full.fullUser && full.fullUser.availableReactions;
    const cls = ar && ar.className;
    console.log('PEER availableReactions className:', cls || '(unset => inherits default)');
    if (ar && ar.reactions) {
      const some = ar.reactions.map((r) => r.emoticon || r.documentId || '?');
      console.log('  PEER allowed (Some):', some.join(' '));
    }
  } catch (e) { console.log('GetFullUser error:', e.message); }

  await tg.disconnect();
  process.exit(0);
})().catch((e) => { console.error('diag fatal:', e.message); process.exit(1); });
