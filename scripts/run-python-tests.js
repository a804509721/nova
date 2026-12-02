#!/usr/bin/env node
// 逐文件跑内核单测：跨解释器查找 + 按失败原因分类。
//
// 为什么不再用 `python -m unittest discover`：
//   1. discover 一遇到 import 失败就把整轮判红。内核测试里有一半是**零第三方依赖**
//      的（只 import 标准库），但在没装 httpx/aiosqlite 的机器上，discover 因为
//      另外一半 import 失败而整体报错——"能不能跑"和"有没有 bug"被混成了同一件事。
//   2. 受限环境里常常只缺一两个包，逐文件跑能明确说出"哪个文件、缺什么"。
//
// 分类规则（只放宽"环境缺依赖"，绝不放宽断言）：
//   - 通过            → 计入通过
//   - ModuleNotFoundError 且缺的不是 nova_kernel 自身 → 记「跳过：缺依赖 X」
//   - 其他任何失败    → 计入失败，并打印尾部报错
//
// 子进程 stderr 重定向到**文件**而不是管道：受限环境里管道会被拒（EPERM），
// 而写文件不会。这也是 scripts/check-syntax.js 用的同一招。
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const testsDir = path.join(root, 'kernel', 'tests');

const venvCandidates = [
  path.join(root, 'kernel', '.venv', 'Scripts', 'python.exe'), // Windows
  path.join(root, 'kernel', '.venv', 'bin', 'python'),         // POSIX
].filter(p => { try { return fs.existsSync(p); } catch { return false; } });

const candidates = [
  ...venvCandidates.map(exe => ({ cmd: exe, pre: [] })),
  { cmd: 'python', pre: [] },
  { cmd: 'python3', pre: [] },
  { cmd: 'py', pre: ['-3'] },
];

function findPython() {
  for (const c of candidates) {
    const r = spawnSync(c.cmd, [...c.pre, '-c', 'import sys; print(sys.version)'], { stdio: 'ignore' });
    // 必须同时满足：起得来（!r.error）且跑得通（status===0）。
    // 只查 !r.error 会踩 Windows 的 Microsoft Store python 存根——
    // 它能被 spawn，但只会打一句"去商店安装"然后退出 9009，
    // 选上它的后果是全部测试文件"FAIL 且 stderr 为空"（实测踩过）。
    if (!r.error && r.status === 0) return c;
  }
  return null;
}

const py = findPython();
if (!py) {
  console.error('[test] 未找到 python / python3 / py 解释器（需要 Python >= 3.10）');
  process.exit(1);
}

const files = fs.existsSync(testsDir)
  ? fs.readdirSync(testsDir).filter(f => f.startsWith('test_') && f.endsWith('.py')).sort()
  : [];
if (!files.length) {
  console.error('[test] kernel/tests 下没有找到 test_*.py');
  process.exit(1);
}

// 不用 mkdtemp：Windows 上它按 0o700 建目录，受限令牌下会造出"自己都进不去"的目录
const tmpDir = path.join(os.tmpdir(), 'nova-pytests-' + process.pid + '-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const errFile = path.join(tmpDir, 'stderr.txt');

const results = { pass: [], skip: [], fail: [] };

try {
  // 不能只靠 PYTHONPATH 环境变量：**嵌入版 Python**（带 pythonXXX._pth，AutoClaw 随包发行的就是）
  // 会完全忽略 PYTHONPATH → 36 个依赖它的测试文件全部 `No module named 'nova_kernel'`（本机实测）。
  // 改用 -c 包装器显式把 kernel/ 插进 sys.path，再以 __main__ 身份跑目标文件，
  // 嵌入版 / 标准版 / venv 行为一致。PYTHONPATH 仍保留给外部工具。
  const bootstrap = [
    'import sys, runpy',
    `sys.path.insert(0, ${JSON.stringify(path.join(root, 'kernel'))})`,
    // 脚本路径从 argv 里摘掉再跑：unittest.main() 会把 sys.argv[1] 当成"要跑的测试名"，
    // 而这里 argv[1] 是文件路径，于是它去 import 一个叫 kernel 的包，
    // 整套测试 42 个文件全报 AttributeError: module '__main__' has no attribute 'kernel'。
    // Windows 上必现（路径带反斜杠），Linux 只是碰巧没炸。
    '_target = sys.argv[1]; sys.argv = sys.argv[:1]',
    'runpy.run_path(_target, run_name="__main__")',
  ].join('; ');

  for (const file of files) {
    const fd = fs.openSync(errFile, 'w');
    let r;
    try {
      r = spawnSync(py.cmd, [...py.pre, '-c', bootstrap, path.join('kernel', 'tests', file)], {
        cwd: root,
        stdio: ['ignore', 'ignore', fd],
        timeout: 600000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONPATH: path.join(root, 'kernel') },
      });
    } finally {
      fs.closeSync(fd);
    }

    let err = '';
    try { err = fs.readFileSync(errFile, 'utf8'); } catch { /* 忽略 */ }
    // 解释器本身起不来（沙箱拒 spawn 等）≠ 测试失败，报错要说清楚，别给空 FAIL
    if (r.error) {
      results.fail.push({ file, tail: `解释器启动失败: ${r.error.message}` });
      console.log(`  FAIL  ${file}  ← 解释器启动失败: ${r.error.message}`);
      continue;
    }

    if (r.status === 0) {
      results.pass.push(file);
      console.log(`  ok    ${file}`);
      continue;
    }

    const missing = err.match(/ModuleNotFoundError: No module named '([^']+)'/);
    if (missing && !missing[1].startsWith('nova_kernel')) {
      results.skip.push({ file, dep: missing[1] });
      console.log(`  skip  ${file}  ← 缺依赖 ${missing[1]}（未安装，无法验证；不是失败）`);
      continue;
    }

    results.fail.push({ file, tail: err.split('\n').filter(Boolean).slice(-4).join('\n') });
    console.log(`  FAIL  ${file}`);
  }
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

const line = '─'.repeat(56);
console.log('\n' + line);
console.log(`Python 内核测试：通过 ${results.pass.length} / 跳过 ${results.skip.length} / 失败 ${results.fail.length}`);
if (results.skip.length) {
  const deps = [...new Set(results.skip.map(s => s.dep))].sort();
  console.log(`跳过的文件缺这些依赖：${deps.join(', ')}`);
  console.log('装依赖后这些会被自动跑起来：npm run kernel:install');
}
if (results.fail.length) {
  console.log('\n失败详情：');
  for (const f of results.fail) {
    console.log(`  ${f.file}\n${f.tail.replace(/^/gm, '    ')}`);
  }
  process.exit(1);
}
process.exit(0);