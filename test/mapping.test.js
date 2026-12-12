'use strict';
/** message_map idempotency + relay_state (last Telegram id). */

const { memStore, } = require('./fakes');
const { TG2WA, WA2TG, hashText } = require('../src/db');

module.exports = {
  async run() {
    const errors = [];
    const store = memStore();
    try {
      // First claim succeeds; a second claim for the same (direction, src) does not.
      const c1 = store.claim(TG2WA, '42', { textHash: hashText('hello') });
      if (!c1.claimed) errors.push('M1: first claim should succeed');
      const c2 = store.claim(TG2WA, '42', { textHash: hashText('hello') });
      if (c2.claimed) errors.push('M1: second claim for same id must NOT succeed (dupe guard)');

      // Same src id in the OTHER direction is independent.
      const c3 = store.claim(WA2TG, '42');
      if (!c3.claimed) errors.push('M2: same id in the other direction should be independent');

      // markSent + alreadyRelayedSameText.
      store.markSent(TG2WA, '42', 'dest1', hashText('hello'));
      if (!store.alreadyRelayedSameText(TG2WA, '42', hashText('hello'))) errors.push('M3: same-text relay should be detected (edit-settle no-op)');
      if (store.alreadyRelayedSameText(TG2WA, '42', hashText('HELLO different'))) errors.push('M3: changed text must NOT count as already-relayed');

      // relay_state monotonic last_tg_id.
      if (store.getLastTgId() !== 0) errors.push('M4: initial last_tg_id should be 0');
      store.setLastTgId(100);
      store.setLastTgId(50); // older — must not move backwards
      if (store.getLastTgId() !== 100) errors.push(`M4: last_tg_id must be monotonic (got ${store.getLastTgId()})`);
      store.setLastTgId(150);
      if (store.getLastTgId() !== 150) errors.push('M4: last_tg_id should advance to 150');
    } finally {
      store.close();
    }
    return errors.length === 0
      ? { pass: true, message: 'message_map dedupe, direction independence, settle no-op, monotonic last_tg_id.' }
      : { pass: false, message: errors.join('\n         ') };
  },
};
