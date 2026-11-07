'use strict';
// 截断的契约测试。现在是红的。
const assert = require('assert');
const { truncateByWidth } = require('../src/text/truncate');
const { displayWidth } = require('../src/text/width');

const cases = [
  // [输入, maxWidth, 期望]
  ['abcdef', 6, 'abcdef'],       // 刚好放得下，不加省略号
  ['abcdef', 7, 'abcdef'],
  ['abcdef', 5, 'abcd…'],        // 留 1 列给 '…'
  ['abcdef', 4, 'abc…'],
  ['中文测试文本', 12, '中文测试文本'],
  ['中文测试文本', 7, '中文测…'],  // 中文每字 2 列
  ['中文测试文本', 6, '中文…'],
  ['文档abc', 5, '文档…'],
  ['', 5, ''],
];

let failed = 0;
for (const [input, maxWidth, expected] of cases) {
  let actual;
  try {
    actual = truncateByWidth(input, maxWidth);
  } catch (e) {
    console.error(`✗ truncateByWidth(${JSON.stringify(input)}, ${maxWidth}) 抛异常 ${e.message}`);
    failed++;
    continue;
  }
  if (actual !== expected) {
    console.error(`✗ truncateByWidth(${JSON.stringify(input)}, ${maxWidth}) => ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
    failed++;
    continue;
  }
  // 不变量：结果宽度绝不许超过 maxWidth
  const w = displayWidth(actual);
  if (w > maxWidth) {
    console.error(`✗ truncateByWidth(${JSON.stringify(input)}, ${maxWidth}) 结果宽度 ${w} 超了上限`);
    failed++;
  }
}

if (failed) {
  console.error(`\n截断契约测试 ${failed} 处失败`);
  process.exit(1);
}
console.log(`✓ 截断契约测试全部通过（${cases.length} 条）`);
