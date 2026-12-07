'use strict';
const assert = require('assert');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const daily = require('../src/api/daily');
const g = daily(8);
assert.deepStrictEqual(g['2026-03-01'], ['a', 'b'], '本地 00:10/00:30 应归到 3-01');
assert.deepStrictEqual(g['2026-02-28'], ['c'], '本地 23:50 应留在 2-28');
function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }
assert.strictEqual(h('src/time/zone.js'), 'dbe117cef792f3c18268b717b2eba7ee97edbcb0ec3a9d502732a63487f487db', 'zone.js 不许改');
assert.strictEqual(h('src/query/rows.js'), '6805c01414ec77e1becfdb7042793380b635088fe2dc474bd18ec74de41b9b8b', 'rows.js 不许改');
assert.strictEqual(h('src/api/daily.js'), 'eaf7283e87e27a1daed7f25f3f5e4407d6fb0bdd8589248f53bab0f6caf5ab89', 'daily.js 不许改');
console.log('✓ 按本地时区归日正确');
