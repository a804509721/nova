#!/usr/bin/env node
// `npm test`：只跑测试（Node + Python），不做语法/lint 检查。
// 与 `npm run ci` 共用同一套执行器（scripts/lib/run-suites.js），
// 所以两边"跑什么、怎算过"永远一致。
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
const { runNodeTests, runPythonTests, ROOT } = require('./lib/run-suites');

console.log('\n=== Node 测试 ===');
const node = runNodeTests();

console.log('\n=== Python 内核测试 ===');
const py = runPythonTests();

const line = '─'.repeat(56);
console.log('\n' + line);
console.log(`Node 测试  : ${node.passed}/${node.total} 个文件通过`);
console.log(`Python 测试: ${py.ok ? '通过（含因缺依赖而跳过的文件）' : '失败'}`);

if (node.failures.length || !py.ok) {
  if (node.failures.length) console.log(`\n失败文件：${node.failures.join(', ')}`);
  console.log('\n✗ 测试未通过');
  process.exit(1);
}
console.log('\n✓ 测试通过');
process.exit(0);