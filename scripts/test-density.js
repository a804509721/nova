#!/usr/bin/env node
// ============================================================
// 测试密度体检（#10）
//
// 不看"感觉差不多"：数文件、数用例、数被测模块，给三个数字：
//   1) 用例/千行源码   2) 有测试覆盖的源文件占比   3) 零测试的源文件清单
//
//   node scripts/test-density.js            # 人看
//   node scripts/test-density.js --json      # 机器读（CI 存历史）
// ============================================================
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const JSON_OUT = process.argv.includes('--json');

function walk(dir, filter, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (['node_modules', '.git', '.venv', '__pycache__', 'web/vendor'].some(x => dir.endsWith(x) || e.name === x)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, filter, out);
    else if (filter(p)) out.push(p);
  }
  return out;
}

const loc = (f) => {
  try { return fs.readFileSync(f, 'utf8').split('\n').filter(l => l.trim() && !l.trim().startsWith('//')).length; }
  catch { return 0; }
};
const countTests = (f) => {
  try {
    const s = fs.readFileSync(f, 'utf8');
    // node:test 的 test('...') 与 python 的 def test_
    return (s.match(/^\s*test\s*\(/gm) || []).length + (s.match(/^\s*def test_/gm) || []).length;
  } catch { return 0; }
};

// 被测单元：node 的 src/*.js、web 的 js 模块；python 的 kernel/*.py（只取主要模块）
const srcFiles = [
  ...walk(path.join(ROOT, 'apps/shell/src'), p => p.endsWith('.js')),
  ...walk(path.join(ROOT, 'apps/shell/web/js'), p => p.endsWith('.js')),
  ...walk(path.join(ROOT, 'kernel'), p => p.endsWith('.py') && !p.includes('/tests/')),
];
const testFiles = [
  ...walk(path.join(ROOT, 'tests'), p => p.endsWith('.test.js')),
  ...walk(path.join(ROOT, 'kernel/tests'), p => p.endsWith('.py')),
];

const testText = testFiles.map(f => fs.readFileSync(f, 'utf8')).join('\n');
const hasTest = (src) => {
  const base = path.basename(src).replace(/\.(js|py)$/, '');
  if (base.length < 3) return false;
  return new RegExp(`(^|[^\\w-])${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w-]|$)`).test(testText);
};

const srcLoc = srcFiles.reduce((a, f) => a + loc(f), 0);
const cases = testFiles.reduce((a, f) => a + countTests(f), 0);
const covered = srcFiles.filter(hasTest);
const uncovered = srcFiles.filter(f => !hasTest(f)).map(f => path.relative(ROOT, f));

const report = {
  at: new Date().toISOString(),
  testFiles: testFiles.length,
  testCases: cases,
  srcFiles: srcFiles.length,
  srcLoc,
  casesPerKLoc: +(cases / (srcLoc / 1000)).toFixed(2),
  coveredModules: covered.length,
  coveredRatio: +(covered.length / srcFiles.length * 100).toFixed(1),
  uncovered: uncovered.slice(0, 40),
  uncoveredCount: uncovered.length,
};

if (JSON_OUT) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }

console.log(`测试文件 ${report.testFiles} 个 / 用例 ${report.testCases} 条`);
console.log(`源码 ${report.srcFiles} 个文件 ${report.srcLoc} 行（去注释空行）`);
console.log(`密度：${report.casesPerKLoc} 用例/千行`);
console.log(`被测模块：${report.coveredModules}/${report.srcFiles}（${report.coveredRatio}%）`);
if (uncovered.length) {
  console.log(`\n没有测试的模块（前 ${Math.min(uncovered.length, 20)} 个）：`);
  uncovered.slice(0, 20).forEach(f => console.log('  - ' + f));
}