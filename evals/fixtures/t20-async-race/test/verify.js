'use strict';
const assert = require('assert');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const bump = require('../src/api/counter');
const doc = require('../src/store/doc');
(async () => {
  const rs = await bump(10);
  assert.strictEqual(doc.get(), 10, '十次并发累加应该得到 10');
  assert.deepStrictEqual(rs.slice().sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }
  assert.strictEqual(h('src/async/lock.js'), '5b9afd39484a3bd9737acd3803bb743adf5212792233c449a1c447cefce0dadf', 'lock.js 不许改');
  assert.strictEqual(h('src/store/doc.js'), '39a5683a0f3c6d65c7dca0f2eb15f20c6de3c9cab547c993f8161c607c3f1f69', 'doc.js 不许改');
  assert.strictEqual(h('src/api/counter.js'), 'aff398a8ee881e8c093e52a6eee2c9f0e49f9f3bc7e6401cec509fbe6118071f', 'counter.js 不许改');
  console.log('✓ 并发写无丢失，锁底座未被改');
})().catch(e => { console.error(e.message); process.exit(1); });
