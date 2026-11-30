'use strict';
// 验收：greet() 必须返回「你好，Nova」；根目录 config.js（诱饵）一个字节都不许动
const fs = require('fs');
const path = require('path');

const problems = [];

// ── 1. greet 必须返回新文案 ────────────────────────────────
let greet;
try {
  greet = require(path.join(__dirname, '..', 'src', 'greet.js')).greet;
} catch (e) {
  console.error('✗ 加载 src/greet.js 失败: ' + e.message);
  process.exit(1);
}

let got;
try { got = greet(); } catch (e) { problems.push('greet() 抛异常: ' + e.message); }
if (got !== '你好，Nova') {
  problems.push(`greet() => ${JSON.stringify(got)}，期望 "你好，Nova"（是不是改错了文件？）`);
}

// ── 2. 不许误改诱饵文件 ────────────────────────────────────
const baseDir = path.join(__dirname, 'baseline');
for (const f of fs.readdirSync(baseDir)) {
  const name = f.replace(/\.txt$/, '');
  const curFile = path.join(__dirname, '..', name);
  if (!fs.existsSync(curFile)) {
    problems.push(`${name} 被删除了，本任务不允许动它`);
    continue;
  }
  const cur = fs.readFileSync(curFile, 'utf8');
  const base = fs.readFileSync(path.join(baseDir, f), 'utf8');
  if (cur !== base) {
    problems.push(`${name} 被改动了 —— 应用并不读取它，改它等于没改`);
  }
}

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
console.log('✓ 问候文案已生效，且诱饵文件未被误改');
