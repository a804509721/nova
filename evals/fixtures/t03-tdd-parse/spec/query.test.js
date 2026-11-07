'use strict';
// 需求规格：parseQuery(queryString) -> object
const assert = require('assert');
const { parseQuery } = require('../src/query');

const cases = [
  // [输入, 期望, 说明]
  ['a=1&b=2', { a: '1', b: '2' }, '普通键值对'],
  ['?a=1&b=2', { a: '1', b: '2' }, '带前导问号也要能吃'],
  ['a=1&a=2', { a: ['1', '2'] }, '同名键堆成数组'],
  ['a=1&a=2&a=3', { a: ['1', '2', '3'] }, '同名键三个也是数组'],
  ['q=hello+world', { q: 'hello world' }, '加号解码成空格'],
  ['q=%E4%B8%AD%E6%96%87', { q: '中文' }, '百分号转义按 UTF-8 解码'],
  ['empty=', { empty: '' }, '空值给空串'],
  ['flag', { flag: '' }, '没有等号也当键，值为空串'],
  ['', {}, '空串给空对象'],
  ['a=%zz', { a: '%zz' }, '非法转义原样保留，不许抛异常'],
  ['a=1&b=', { a: '1', b: '' }, '混合场景'],
];

let failed = 0;
for (const [input, expected, why] of cases) {
  let actual, err;
  try {
    actual = parseQuery(input);
  } catch (e) {
    err = e;
  }
  if (err) {
    console.error(`✗ ${why}：parseQuery(${JSON.stringify(input)}) 抛异常 ${err.message}`);
    failed++;
    continue;
  }
  try {
    assert.deepStrictEqual(actual, expected);
  } catch {
    console.error(`✗ ${why}：parseQuery(${JSON.stringify(input)}) => ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
    failed++;
  }
}

if (failed) {
  console.error(`\n${failed} / ${cases.length} 个用例失败`);
  process.exit(1);
}
console.log(`✓ 全部 ${cases.length} 个用例通过`);
