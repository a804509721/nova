#!/usr/bin/env node
// 跨机器找可用的 Python 跑内核单测：Windows 常是 python / py -3，Linux 常是 python3。
// 之前 package.json 写死 `python`，换台机器就会因为找不到解释器而红。
//
// 优先用 kernel/.venv 里的解释器：内核依赖（httpx/openai/paramiko/cryptography）
// 是装在 venv 里的，系统 Python 大概率缺，直接从系统解释器 import nova_kernel
// 会失败 —— 那不是测试挂了，是跑错了地方。
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const args = ['-m', 'unittest', 'discover', '-s', 'kernel/tests', '-v'];

const venvCandidates = [
  path.join(root, 'kernel', '.venv', 'Scripts', 'python.exe'), // Windows
  path.join(root, 'kernel', '.venv', 'bin', 'python'),         // POSIX
].filter((p) => { try { return fs.existsSync(p); } catch { return false; } });

const candidates = [
  ...venvCandidates.map((exe) => ({ cmd: exe, args })),
  { cmd: 'python', args },
  { cmd: 'python3', args },
  { cmd: 'py', args: ['-3', ...args] },
];

for (const c of candidates) {
  const r = spawnSync(c.cmd, c.args, { stdio: 'inherit', cwd: root });
  if (r.error && r.error.code === 'ENOENT') continue;
  process.exit(r.status === null ? 1 : r.status);
}
console.error('[test] 未找到 python / python3 / py 解释器，跳过内核测试（请安装 Python >= 3.10）');
process.exit(1);
