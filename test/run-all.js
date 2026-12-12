#!/usr/bin/env node
'use strict';
/** Run all instinct-relay unit tests. No network, no real Telegram/WhatsApp. */

const fs = require('fs');
const path = require('path');

const dir = __dirname;
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort();

(async () => {
  let passed = 0;
  let failed = 0;
  console.log(`\n🧪 instinct-relay: ${files.length} test file(s)\n`);
  for (const f of files) {
    try {
      const mod = require(path.join(dir, f));
      const r = typeof mod.run === 'function' ? await mod.run() : { pass: false, message: 'no run() export' };
      if (r.pass) { console.log(`  ✅ PASS  ${f}`); if (r.message) console.log(`         ${r.message}`); passed++; }
      else { console.log(`  ❌ FAIL  ${f}`); console.log(`         ${r.message}`); failed++; }
    } catch (e) {
      console.log(`  ❌ ERROR ${f}`); console.log(`         ${e.stack || e.message}`); failed++;
    }
  }
  console.log(`\n─────────────\n  ${passed} passed, ${failed} failed\n─────────────\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
