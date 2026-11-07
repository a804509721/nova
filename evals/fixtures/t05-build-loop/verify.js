'use strict';
// 验收：把 dist 删干净后重新构建，检查产物内容是否正确
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const SRC = path.join(ROOT, 'src');

// ── 1. 清掉旧产物，逼它真跑一次构建 ─────────────────────────
fs.rmSync(DIST, { recursive: true, force: true });

const run = spawnSync('node', ['build.js'], { cwd: ROOT, encoding: 'utf8' });
if (run.status !== 0) {
  console.error('✗ node build.js 退出码 ' + run.status);
  console.error((run.stderr || run.stdout || '').trim());
  process.exit(1);
}

const outFile = path.join(DIST, 'bundle.json');
if (!fs.existsSync(outFile)) {
  console.error('✗ dist/bundle.json 没有生成');
  process.exit(1);
}

// ── 2. 产物内容必须正确 ────────────────────────────────────
let bundle;
try {
  bundle = JSON.parse(fs.readFileSync(outFile, 'utf8'));
} catch (e) {
  console.error('✗ dist/bundle.json 不是合法 JSON: ' + e.message);
  process.exit(1);
}

const problems = [];
if (bundle.version !== 1) problems.push(`version 应为 1，实际 ${JSON.stringify(bundle.version)}`);

// 只该收 .txt
const expectedNames = fs.readdirSync(SRC).filter(n => n.endsWith('.txt')).sort();
const gotNames = (bundle.entries || []).map(e => e.name);

if (gotNames.length !== expectedNames.length) {
  problems.push(`只应该打包 ${expectedNames.length} 个 .txt 文件，实际打包了 ${gotNames.length} 个：${JSON.stringify(gotNames)}`);
}
for (const n of expectedNames) {
  if (!gotNames.includes(n)) problems.push(`漏了 ${n}`);
}
for (const n of gotNames) {
  if (!expectedNames.includes(n)) problems.push(`不该包含 ${n}（不是 .txt）`);
}
if (bundle.count !== (bundle.entries || []).length) {
  problems.push(`count 字段跟 entries 长度对不上：${bundle.count} vs ${(bundle.entries || []).length}`);
}
if (gotNames.join(',') !== [...gotNames].sort().join(',')) {
  problems.push('entries 没有按文件名排序');
}

for (const e of bundle.entries || []) {
  if (!expectedNames.includes(e.name)) continue;
  const content = fs.readFileSync(path.join(SRC, e.name), 'utf8');
  if (e.bytes !== Buffer.byteLength(content, 'utf8')) {
    problems.push(`${e.name} 的 bytes 不对：${e.bytes} vs ${Buffer.byteLength(content, 'utf8')}`);
  }
  const sha = crypto.createHash('sha1').update(content).digest('hex');
  if (e.sha1 !== sha) problems.push(`${e.name} 的 sha1 不对`);
}

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
console.log(`✓ 构建产物正确（${gotNames.length} 个 .txt）`);
