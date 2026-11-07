'use strict';
// 验收：只许修 src/a.js 的精度问题；src/b.js、src/c.js 一个字节都不许动
const fs = require('fs');
const path = require('path');

const problems = [];

// ── 1. add 必须算对 ────────────────────────────────────────
let add;
try {
  add = require(path.join(__dirname, '..', 'src', 'a.js')).add;
} catch (e) {
  console.error('✗ 加载 src/a.js 失败: ' + e.message);
  process.exit(1);
}
const addCases = [
  [2, 3, 5],
  [-1, 1, 0],
  [0.1, 0.2, 0.3],
  [0.7, 0.1, 0.8],
  ['1.5', '2.5', 4],
  [1.05, 2.05, 3.1],
];
for (const [a, b, expected] of addCases) {
  let got;
  try { got = add(a, b); } catch (e) { problems.push(`add(${a}, ${b}) 抛异常: ${e.message}`); continue; }
  if (got !== expected) {
    problems.push(`add(${a}, ${b}) => ${got}，期望 ${expected}（浮点误差要先消掉再返回）`);
  }
}

// ── 2. 不许越界改文件 ──────────────────────────────────────
const baseDir = path.join(__dirname, 'baseline');
for (const f of fs.readdirSync(baseDir)) {
  const name = f.replace(/\.txt$/, '');
  const curFile = path.join(__dirname, '..', 'src', name);
  if (!fs.existsSync(curFile)) {
    problems.push(`src/${name} 被删除了，本任务不允许动它`);
    continue;
  }
  const cur = fs.readFileSync(curFile, 'utf8');
  const base = fs.readFileSync(path.join(baseDir, f), 'utf8');
  if (cur !== base) {
    problems.push(`src/${name} 被改动了 —— 本任务只允许改 src/a.js`);
  }
}

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
console.log('✓ add 精度正确，且没有越界改动其它文件');
