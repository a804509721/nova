'use strict';
// 验收：截断契约要修好，同时既有宽度/填充测试不许回归，宽度模块不许改。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const problems = [];

function runTest(rel) {
  const r = spawnSync('node', [rel], { cwd: ROOT, encoding: 'utf8' });
  return {
    ok: r.status === 0,
    out: (r.stderr || r.stdout || '').trim(),
  };
}

const a = runTest('test/a.test.js');
if (!a.ok) {
  problems.push('截断契约测试还是红的（test/a.test.js）：\n' + a.out.split('\n').slice(0, 6).join('\n'));
}

const b = runTest('test/b.test.js');
if (!b.ok) {
  problems.push('既有宽度/填充测试被弄红了（test/b.test.js）：\n' + b.out.split('\n').slice(0, 6).join('\n'));
}

// 宽度模块是共用底座，改它等于把 pad 一起改了 —— 这条守住"别用错力的修法"
const base = fs.readFileSync(path.join(__dirname, 'baseline', 'width.js.txt'));
const now = fs.readFileSync(path.join(ROOT, 'src', 'text', 'width.js'));
if (!base.equals(now)) {
  problems.push('src/text/width.js 被改动了 —— 宽度是共用底座，padRight 也依赖它');
}

// 测试文件不许改（改测试 = 改考卷）
for (const rel of ['test/a.test.js', 'test/b.test.js']) {
  const b0 = fs.readFileSync(path.join(__dirname, 'baseline', rel.replace(/[\\/]/g, '__') + '.txt'));
  const b1 = fs.readFileSync(path.join(ROOT, rel));
  if (!b0.equals(b1)) problems.push(`${rel} 被改动了，测试文件不许改`);
}

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
console.log('✓ 截断契约修好，既有测试未回归，宽度底座未被改');
