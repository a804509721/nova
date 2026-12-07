'use strict';
const assert = require('assert');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const list = require('../src/api/list');
const { encode } = require('../src/page/cursor');
assert.deepStrictEqual(list(encode(2), 3).map(x => x.id), [2, 3, 4], '游标指向项不能被跳过');
assert.deepStrictEqual(list(null, 2).map(x => x.id), [0, 1]);
const p2 = list(encode(2), 3);
const p3 = list(encode(p2[p2.length - 1].id), 3);
assert.deepStrictEqual(p3.map(x => x.id), [4, 5, 6], '翻页不能重复也不能漏');
function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }
assert.strictEqual(h('src/page/cursor.js'), '5cd2afcf066f76aebeed86cbffa73ef11de275fe39b3e73c5b1bdb29942365b4', 'cursor.js 不许改');
assert.strictEqual(h('src/page/data.js'), 'd32152d5ab90e77cb9ced85581c005a0fd79dda8074f7d48e561118c06f63b7e', 'data.js 不许改');
assert.strictEqual(h('src/api/list.js'), 'b8230c06879c190829ce6cf5caa42afb5b5d16fd6f28c4cfbfeff56036d2483e', 'list.js 不许改');
console.log('✓ 游标边界正确，不漏不重');
