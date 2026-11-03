#!/usr/bin/env node
// ============================================================
// Nova 一键启动
//
//   node start.js            正常启动
//   node start.js --no-open  不自动开浏览器
//   node start.js --skip-kernel  跳过内核依赖检查（只想用 codex/hermes 时）
//
// 做三件事，按耗时从长到短：
//   1. 环境自检（node 版本、python 是否可用）
//   2. 内核依赖（kernel/.venv 缺失才装，装失败不阻塞启动）
//   3. 起壳（apps/shell），打印地址
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync, exec } = require('child_process');

const ROOT = __dirname;
const KERNEL_DIR = path.join(ROOT, 'kernel');
const SHELL_ENTRY = path.join(ROOT, 'apps', 'shell', 'src', 'index.js');
const IS_WIN = process.platform === 'win32';

const argv = process.argv.slice(2);
const NO_OPEN = argv.includes('--no-open');
const SKIP_KERNEL = argv.includes('--skip-kernel');

const c = {
  dim: s => `\x1b[2m${s}\x1b[0m`,
  ok: s => `\x1b[32m${s}\x1b[0m`,
  warn: s => `\x1b[33m${s}\x1b[0m`,
  err: s => `\x1b[31m${s}\x1b[0m`,
  bold: s => `\x1b[1m${s}\x1b[0m`,
};
const log = (...a) => console.log(...a);
const step = (n, msg) => log(`${c.dim(`[${n}/4]`)} ${msg}`);

// ── 1. 环境自检 ─────────────────────────────────────────────
function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    log(c.err(`Node 版本过低：${process.versions.node}，需要 >= 18`));
    process.exit(1);
  }
  return process.versions.node;
}

function findPython() {
  const candidates = IS_WIN
    ? [['python', []], ['py', ['-3']], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [cmd, pre] of candidates) {
    try {
      const r = spawnSync(cmd, [...pre, '-c', 'import sys;print("%d.%d" % sys.version_info[:2])'],
        { encoding: 'utf8', timeout: 8000 });
      if (r.status === 0) {
        const ver = (r.stdout || '').trim();
        const [maj, min] = ver.split('.').map(Number);
        if (maj === 3 && min >= 10) {
          return { cmd, pre, ver };
        }
        return { cmd, pre, ver, tooOld: true };
      }
    } catch { /* 继续试下一个 */ }
  }
  return null;
}

// ── 2. 内核依赖 ─────────────────────────────────────────────
function venvPython() {
  const p = IS_WIN
    ? path.join(KERNEL_DIR, '.venv', 'Scripts', 'python.exe')
    : path.join(KERNEL_DIR, '.venv', 'bin', 'python');
  return fs.existsSync(p) ? p : null;
}

function acpBin() {
  const p = IS_WIN
    ? path.join(KERNEL_DIR, '.venv', 'Scripts', 'devagent-acp.exe')
    : path.join(KERNEL_DIR, '.venv', 'bin', 'devagent-acp');
  return fs.existsSync(p) ? p : null;
}

function ensureKernel(py) {
  if (argv.includes('--reinstall')) {
    fs.rmSync(path.join(KERNEL_DIR, '.venv'), { recursive: true, force: true });
  }
  if (acpBin()) {
    log(c.ok('  内核就绪') + c.dim('  ' + path.relative(ROOT, acpBin())));
    return true;
  }
  if (!py) {
    log(c.warn('  未找到 Python 3.10+，内核不可用；codex / hermes 执行器仍可使用'));
    return false;
  }
  if (py.tooOld) {
    log(c.warn(`  Python ${py.ver} 版本过低（需要 3.10+），内核不可用`));
    return false;
  }

  log(c.dim(`  创建虚拟环境（python ${py.ver}）…`));
  const venv = spawnSync(py.cmd, [...py.pre, '-m', 'venv', path.join(KERNEL_DIR, '.venv')],
    { stdio: 'inherit', cwd: KERNEL_DIR });
  if (venv.status !== 0) {
    log(c.warn('  虚拟环境创建失败，跳过内核'));
    return false;
  }

  const vp = venvPython();
  log(c.dim('  安装内核依赖（首次约 30 秒）…'));
  const pip = spawnSync(vp, ['-m', 'pip', 'install', '-q', '-e', '.'],
    { stdio: 'inherit', cwd: KERNEL_DIR });
  if (pip.status !== 0) {
    log(c.warn('  依赖安装失败。手动执行：'));
    log(c.dim(`    cd kernel && ${IS_WIN ? '.venv\\Scripts\\pip' : '.venv/bin/pip'} install -e .`));
    return false;
  }
  log(c.ok('  内核安装完成'));
  return true;
}

// ── 启动 ────────────────────────────────────────────────────
function ensureShellDeps() {
  const shellDir = path.join(ROOT, 'apps', 'shell');
  const modDir = path.join(shellDir, 'node_modules');
  if (fs.existsSync(modDir)) {
    log(c.ok('  依赖就绪'));
    return;
  }
  log(c.dim('  安装外壳依赖（只需 ws 一个包）…'));
  // Windows 上 npm 是 .cmd，spawnSync 不带 shell 会直接 ENOENT
  const npm = IS_WIN ? 'npm.cmd' : 'npm';
  const r = spawnSync(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'],
    { cwd: shellDir, stdio: 'inherit', shell: IS_WIN });
  if (r.status !== 0) {
    if (r.error) log(c.err('  ' + r.error.message));
    log(c.err('  依赖安装失败，请手动执行： cd apps/shell && npm install'));
    process.exit(1);
  }
}

function main() {
  log('');
  log(c.bold('  Nova') + c.dim('  ·  编码 agent 工作台'));
  log('');

  step(1, '检查运行环境');
  const nodeVer = checkNode();
  log(c.dim(`  node ${nodeVer}`));

  step(2, '检查执行内核');
  let kernelOk = false;
  if (SKIP_KERNEL) {
    log(c.dim('  已跳过（--skip-kernel）'));
  } else {
    kernelOk = ensureKernel(findPython());
  }

  step(3, '检查外壳依赖');
  ensureShellDeps();

  step(4, '启动外壳');
  if (!fs.existsSync(SHELL_ENTRY)) {
    log(c.err(`  找不到外壳入口：${SHELL_ENTRY}`));
    process.exit(1);
  }
  // 内核不可用时给出提示，但不阻塞：codex / hermes 执行器仍然能跑
  if (!kernelOk) {
    log(c.dim('  提示：设置页里选 codex 或 hermes 执行器仍可正常使用'));
  }

  process.env.NOVA_ROOT = ROOT;
  require(SHELL_ENTRY);

  const config = require(path.join(ROOT, 'apps', 'shell', 'src', 'config.js'));
  const url = `http://${config.listenHost}:${config.listenPort}`;
  setTimeout(() => {
    log('');
    log('  ' + c.ok('就绪') + '  ' + c.bold(url));
    log(c.dim('  数据目录  ' + path.relative(ROOT, config.dataDir)));
    log(c.dim('  内核      ' + (kernelOk ? '已接入' : '未接入')));
    log(c.dim('  Ctrl+C 退出'));
    log('');
    if (!NO_OPEN) openBrowser(url);
  }, 600);
}

function openBrowser(url) {
  const cmd = IS_WIN ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"`
      : `xdg-open "${url}"`;
  try { exec(cmd, () => {}); } catch { /* 打不开就算了，地址已打印 */ }
}

main();
