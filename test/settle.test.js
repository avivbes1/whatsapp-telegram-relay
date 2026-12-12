'use strict';
/** SettleBuffer: fire once after quiet, and cap at maxMs under constant edits. */

const { SettleBuffer } = require('../src/settle');
const { Clock } = require('./fakes');

module.exports = {
  async run() {
    const errors = [];

    // ── Quiet-settle: edits reset the quiet timer; fire once with final text ──
    {
      const clk = new Clock();
      const sb = new SettleBuffer({ quietMs: 1000, maxMs: 5000, setTimer: (fn, ms) => clk.set(fn, ms), clearTimer: (id) => clk.clear(id), now: () => clk.now() });
      const fired = [];
      sb.update('m1', 'a', (id, t) => fired.push(t));
      clk.advance(500);                       // 0.5s — still streaming
      sb.update('m1', 'ab', (id, t) => fired.push(t));
      clk.advance(999);                       // quiet (from t=500) elapses at 1500; now 1499
      if (fired.length !== 0) errors.push(`S1: fired too early (${fired.length})`);
      clk.advance(1);                         // t=1500 → quiet elapsed
      if (fired.length !== 1) errors.push(`S1: should fire exactly once (got ${fired.length})`);
      if (fired[0] !== 'ab') errors.push(`S1: should fire with final text "ab" (got "${fired[0]}")`);
    }

    // ── Max-cap: constant edits (never quiet) still fire by maxMs ──
    {
      const clk = new Clock();
      const sb = new SettleBuffer({ quietMs: 1000, maxMs: 5000, setTimer: (fn, ms) => clk.set(fn, ms), clearTimer: (id) => clk.clear(id), now: () => clk.now() });
      const fired = [];
      sb.update('m2', 'x0', (id, t) => fired.push(t));
      for (let i = 1; i <= 5; i++) {          // edit every 900ms (< quiet) → quiet never elapses
        clk.advance(900);
        sb.update('m2', 'x' + i, (id, t) => fired.push(t));
      }
      // t=4500 now; maxMs timer set at t=0 fires at 5000.
      if (fired.length !== 0) errors.push(`S2: should not have fired before maxMs (got ${fired.length})`);
      clk.advance(500);                       // t=5000 → maxMs
      if (fired.length !== 1) errors.push(`S2: should fire once at maxMs (got ${fired.length})`);
      if (fired[0] !== 'x5') errors.push(`S2: maxMs fire should carry latest text "x5" (got "${fired[0]}")`);
      if (sb.size() !== 0) errors.push('S2: buffer should be empty after firing');
    }

    return errors.length === 0
      ? { pass: true, message: 'Edit-settle fires once after quiet, and caps at maxMs under constant edits.' }
      : { pass: false, message: errors.join('\n         ') };
  },
};
