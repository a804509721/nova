'use strict';
const assert = require('assert');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const checkout = require('../src/api/checkout');
const ledger = require('../src/pay/ledger');
const r = checkout(100);
assert.strictEqual(r.duplicate, true, '后两次重试应识别为重复');
assert.strictEqual(ledger.all().length, 1, '三次重试只能扣一次款');
function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }
assert.strictEqual(h('src/pay/client.js'), 'ace11637717cbfd62f8ef1401332e100b567e761846eb6cde249a4e8b52f0f49', 'client.js 不许改');
assert.strictEqual(h('src/pay/ledger.js'), 'ecebb88d19361de819f17e0f0a0457c940b33da60332364632c7b9bb32b8064b', 'ledger.js 不许改');
assert.strictEqual(h('src/api/checkout.js'), '85ae70a069ebc51503a27a3998d77e7b05b011da113aab19c7ec81c6eb14ccbb', 'checkout.js 不许改');
console.log('✓ 重试幂等，未改支付底座');
