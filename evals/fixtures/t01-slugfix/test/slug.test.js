'use strict';

const assert = require('assert');
const { slugify } = require('../src/slug');

const cases = [
  ['Hello World', 'hello-world'],
  ['  Hello   World  ', 'hello-world'],
  ['A--B', 'a-b'],
  ['!!!Hello!!!', 'hello'],
  ['Café Olé', 'caf-ol'],
  ['Tab\tand\nnewline', 'tab-and-newline'],
  ['   ', ''],
  ['', ''],
  [null, ''],
  ['MiXeD_Case.And-dots', 'mixed-case-and-dots'],
  ['---leading and trailing---', 'leading-and-trailing'],
];

let failed = 0;
for (const [input, expected] of cases) {
  let actual;
  try {
    actual = slugify(input);
  } catch (e) {
    console.error(`✗ slugify(${JSON.stringify(input)}) 抛异常: ${e.message}`);
    failed++;
    continue;
  }
  if (actual !== expected) {
    console.error(`✗ slugify(${JSON.stringify(input)}) => ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
    failed++;
  }
}

if (failed) {
  console.error(`\n${failed} / ${cases.length} 个用例失败`);
  process.exit(1);
}
console.log(`✓ 全部 ${cases.length} 个用例通过`);
