'use strict';
const assert = require('assert');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const order = require('../src/api/order');
const { transition } = require('../src/flow/machine');
assert.strictEqual(order.pay('draft'), 'paid', '合法跃迁要放行');
assert.throws(() => order.cancel('paid'), /illegal transition/, '已支付不能直接取消');
assert.throws(() => transition('shipped', 'ship'), /illegal transition/, '终态不能再流转');
function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }
assert.strictEqual(h('src/flow/rules.js'), 'ec39313125e27cb19649ab34b868c33009015a86fb53b8ac63dd5a4fd8401b52', 'rules.js 不许改');
assert.strictEqual(h('src/flow/events.js'), '51233eb9492bbc2112a4fc6560293112f1d69af49ad02e28db4427d09cb9dc3d', 'events.js 不许改');
assert.strictEqual(h('src/api/order.js'), '5cfa6937bfeb1ea1b17ef1f72b6e39d258a8d1eea1fc72a365b2897cd2f28ddb', 'order.js 不许改');
console.log('✓ 非法跃迁被拦住，规则表未被改');
