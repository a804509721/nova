#!/usr/bin/env node
// 跨机器找可用的 Python 跑内核单测：Windows 常是 python / py -3，Linux 常是 python3。
// 之前 package.json 写死 `python`，换台机器就会因为找不到解释器而红。
'use strict';
const { spawnSync } = require('child_process');

const args = ['-m', 'unittest', 'discover', '-s', 'kernel/tests', '-v'];
const candidates = [
  { cmd: 'python', args },
  { cmd: 'python3', args },
  { cmd: 'py', args: ['-3', ...args] },
];

for (const c of candidates) {
  const r = spawnSync(c.cmd, c.args, { stdio: 'inherit', cwd: require('path').join(__dirname, '..') });
  if (r.error && r.error.code === 'ENOENT') continue;
  process.exit(r.status === null ? 1 : r.status);
}
console.error('[test] 未找到 python / python3 / py 解释器，跳过内核测试（请安装 Python >= 3.10）');
process.exit(1);
