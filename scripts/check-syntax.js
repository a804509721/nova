#!/usr/bin/env node
// 全量 JS 语法自检：统一按 ES module 语法解析（CJS 的 require 是运行时调用，语法同样合法），
// 覆盖外壳、插件、Web 前端、脚本与测试，避免新增模块漏检。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.venv', '.git', 'data', 'workspace', 'vendor', 'verify-tmp']);
const files = [];

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) files.push(p);
  }
}
walk(ROOT);

const failed = [];
for (const f of files) {
  const r = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: fs.readFileSync(f, 'utf8'), encoding: 'utf8',
  });
  if (r.status !== 0) failed.push(path.relative(ROOT, f) + ': ' + String(r.stderr || '').split('\n')[0]);
}
if (failed.length) {
  console.error('语法检查失败:\n  ' + failed.join('\n  '));
  process.exit(1);
}
console.log(`[check] ${files.length} 个 JS 文件语法通过`);
