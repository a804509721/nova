'use strict';

const assert = require('assert');
const pad = require('../vendor/left-pad');
const { orderCode, cell } = require('../app');

const cases = [];

function check(why, fn, expected) {
  cases.push({ why, fn, expected });
}

check('orderCode(42) 补零到 6 位', () => orderCode(42), 'ORD-000042');
check('orderCode(1234567) 超长不截断', () => orderCode(1234567), 'ORD-1234567');
check('pad 默认用空格补', () => pad('abc', 5), '  abc');
check('pad 目标长度小于原串时原样返回', () => pad('abcdef', 3), 'abcdef');
check('pad 接受数字入参', () => pad(7, 3, '0'), '007');
check('pad 目标长度小于等于原串时不补', () => pad('abc', 3), 'abc');
check('cell 用空格补齐列宽', () => cell('hi', 5), '[   hi]');

let failed = 0;
for (const { why, fn, expected } of cases) {
  let actual, err;
  try { actual = fn(); } catch (e) { err = e; }
  if (err) {
    console.error(`✗ ${why}：抛异常 ${err.message}`);
    failed++;
    continue;
  }
  try {
    assert.strictEqual(actual, expected);
  } catch {
    console.error(`✗ ${why}：实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
    failed++;
  }
}

if (failed) {
  console.error(`\n${failed} / ${cases.length} 个用例失败`);
  process.exit(1);
}
console.log(`✓ 全部 ${cases.length} 个用例通过`);
