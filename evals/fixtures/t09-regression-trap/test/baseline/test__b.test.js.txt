'use strict';
// 显示宽度与右填充的既有测试。现在是绿的，谁都不许把它弄红。
const assert = require('assert');
const { displayWidth } = require('../src/text/width');
const { padRight } = require('../src/text/pad');

let failed = 0;
function check(name, fn) {
  try {
    fn();
  } catch (e) {
    console.error(`✗ ${name}\n  ${e.message}`);
    failed++;
  }
}

check('ASCII 每字符 1 列', () => {
  assert.strictEqual(displayWidth('abc'), 3);
  assert.strictEqual(displayWidth(''), 0);
});

check('中文每字 2 列', () => {
  assert.strictEqual(displayWidth('中文'), 4);
  assert.strictEqual(displayWidth('文档abc'), 7);
});

check('全角标点算 2 列', () => {
  assert.strictEqual(displayWidth('，'), 2);
  assert.strictEqual(displayWidth('！'), 2);
});

check('emoji 算 2 列且不拆代理对', () => {
  assert.strictEqual(displayWidth('😀'), 2);
  assert.strictEqual(displayWidth('😀😀'), 4);
});

check('null / undefined 安全', () => {
  assert.strictEqual(displayWidth(null), 0);
  assert.strictEqual(displayWidth(undefined), 0);
});

check('padRight 按显示宽度补空格', () => {
  assert.strictEqual(padRight('ab', 5), 'ab   ');
  assert.strictEqual(padRight('中', 4), '中  ');
  assert.strictEqual(padRight('中文', 5), '中文 ');
});

check('padRight 够宽就不动、不截断', () => {
  assert.strictEqual(padRight('abcd', 2), 'abcd');
  assert.strictEqual(padRight('', 3), '   ');
});

if (failed) {
  console.error(`\n既有宽度/填充测试 ${failed} 处失败`);
  process.exit(1);
}
console.log('✓ 既有宽度/填充测试全部通过');
