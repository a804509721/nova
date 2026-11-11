#!/usr/bin/env node
// 全量 JS 语法自检：统一按 ES module 语法解析（CJS 的 require 是运行时调用，语法同样合法），
// 覆盖外壳、插件、Web 前端、脚本与测试，避免新增模块漏检。
//
// 实现细节（吃过亏）：**不能用管道把源码喂给 `node --input-type=module --check`**。
// 受限环境（沙箱/受限令牌）会直接 EPERM，整个自检变成"全部失败"的假红灯。
// 改成：把源码写成临时 `.mjs`，`node --check <路径>` 读文件——不经过任何管道。
// 子进程的 stderr 也重定向到文件而不是管道，同样是为了绕开 pipe。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.venv', '.git', 'data', 'workspace', 'vendor', 'verify-tmp']);
const files = [];

function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (SKIP.has(e.name) || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) files.push(p);
  }
}
walk(ROOT);

// 不用 mkdtemp：Windows 上它按 0o700 建目录，受限令牌下会造出"自己都进不去"的目录
const tmpDir = path.join(os.tmpdir(), 'nova-syntax-' + process.pid + '-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const tmpFile = path.join(tmpDir, 'check.mjs');
const errFile = path.join(tmpDir, 'stderr.txt');

const failed = [];
try {
  for (const f of files) {
    fs.writeFileSync(tmpFile, fs.readFileSync(f, 'utf8'), 'utf8');
    const errFd = fs.openSync(errFile, 'w');
    let r;
    try {
      r = spawnSync(process.execPath, ['--check', tmpFile], {
        stdio: ['ignore', 'ignore', errFd],
      });
    } finally {
      fs.closeSync(errFd);
    }
    if (r.status !== 0) {
      let detail = '';
      try { detail = fs.readFileSync(errFile, 'utf8').split('\n').filter(Boolean).slice(0, 3).join(' '); } catch {}
      failed.push(path.relative(ROOT, f) + (detail ? '  ← ' + detail.slice(0, 200) : ''));
    }
  }
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

if (failed.length) {
  console.error(`语法检查失败 ${failed.length}/${files.length}：\n  ` + failed.join('\n  '));
  process.exit(1);
}
console.log(`[check] ${files.length} 个 JS 文件语法通过`);
