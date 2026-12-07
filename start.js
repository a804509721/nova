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

// GitPython 在 import 那一刻就会去找 git 可执行文件，找不到直接抛异常退出。
// 普通用户的机器（以及开发机上的桌面环境）根本没有 git：这台机器上 git 只是
// WorkBuddy 自带的 Git for Windows，只活在它自己的 PATH 里。于是内核依赖明明
// 装齐了，自检却被判成「不可用」，界面上写着「内核未接入」。
// git 只是工作区能力之一，缺了不该连启动都拦。这里静音它的启动检查，
// 真用到 git 时再在具体功能里报错。
if (!process.env.GIT_PYTHON_REFRESH) process.env.GIT_PYTHON_REFRESH = 'quiet';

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

// ── 包内自带的 Python ───────────────────────────────────────
// 发行包把 python-3.11 embeddable 和内核依赖都打好了：有它就直接用，
// 不找系统 python、不建 venv、不联网 pip —— 这是"双击就能用"的关键。
// 顺序：NOVA_PYTHON（桌面端注入）> resources 里的兄弟目录（打包态）> desktop/vendor（开发态）
function bundledPython() {
  const rel = IS_WIN ? ['python.exe'] : ['bin', 'python'];
  const cands = [
    process.env.NOVA_PYTHON,
    path.join(ROOT, '..', 'python', ...rel),
    path.join(ROOT, 'desktop', 'vendor', 'python', ...rel),
  ].filter(Boolean);
  return cands.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || '';
}

const KERNEL_IMPORTS = 'import httpx, yaml, aiosqlite, git, pydantic, openai, mcp, paramiko';

/** 这个 python 里内核依赖齐不齐？齐了就不用再装任何东西 */
function pythonHasKernelDeps(py) {
  try {
    const r = spawnSync(py, ['-c', KERNEL_IMPORTS],
      { stdio: 'ignore', timeout: 20000, windowsHide: true });
    return !r.error && r.status === 0;
  } catch { return false; }
}

function acpBin() {
  const p = IS_WIN
    ? path.join(KERNEL_DIR, '.venv', 'Scripts', 'nova-acp.exe')
    : path.join(KERNEL_DIR, '.venv', 'bin', 'nova-acp');
  return fs.existsSync(p) ? p : null;
}

// 探测索引源是否真的可用。
// 起因：某台开发机所在网络对清华源直接返回 403，而「清华优先」的写法会让
// 每次首装都先白失败一轮，屏幕上刷出
//   ERROR: Could not find a version that satisfies the requirement hatchling
// 用户以为项目坏了。探测一次 1 秒，比盲试便宜得多。
async function probeIndex(url) {
  if (!url) return true;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    const res = await fetch(url, { signal: ctl.signal });
    clearTimeout(timer);
    return !!res.ok; // 403 / 404 一律当不可用
  } catch { return false; }
}

async function ensureKernel(py) {
  if (argv.includes('--reinstall')) {
    fs.rmSync(path.join(KERNEL_DIR, '.venv'), { recursive: true, force: true });
  }
  // 自带运行时：依赖已随包打好，这一支是"零环境"发行版走的路
  const bp = bundledPython();
  if (bp && pythonHasKernelDeps(bp)) {
    process.env.NOVA_PYTHON = bp;
    log(c.ok('  内核就绪') + c.dim('  自带运行时 ' + path.relative(ROOT, bp)));
    return true;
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
  log(c.dim('  中途出现 ERROR 是当前源的问题，会自动换源重试，不用管'));
  // 国内直连 pypi 十次有九次超时，新人看到的就是"装不上、项目坏了"。
  // 默认先走清华源，失败自动回退；用户自己设了 PIP_INDEX_URL 就不插手。
  // 但清华源并非处处可达（有的内网直接 403），所以先探一次再决定用不用。
  const userIndex = process.env.PIP_INDEX_URL;
  const TUNA = 'https://pypi.tuna.tsinghua.edu.cn/simple';
  const sources = [];
  if (userIndex) {
    sources.push({ index: '', label: '沿用环境里的 PIP_INDEX_URL' });
  } else {
    if (await probeIndex(TUNA)) {
      sources.push({ index: TUNA, label: '清华镜像' });
    } else {
      log(c.dim('  清华镜像在当前网络不可达，直接用默认源'));
    }
    sources.push({ index: '', label: '默认源' });
  }
  let installed = false;
  for (const src of sources) {
    const args = ['-m', 'pip', 'install', '-q', '--disable-pip-version-check'];
    if (src.index) args.push('-i', src.index);
    args.push('-e', '.');
    log(c.dim(`  依赖源：${src.label}`));
    // 这里必须让 pip 自己开 build isolation：kernel 的构建后端是 hatchling，
    // 做可编辑安装还要 editables，pip 在隔离环境里会一并装上。
    // 试过预装 hatchling + --no-build-isolation，反而会因为缺 editables 报
    //   ModuleNotFoundError: No module named 'editables'
    // 把 pip 的依赖管理换成手工，得不偿失。
    const r = spawnSync(vp, args, {
      stdio: 'inherit', cwd: KERNEL_DIR,
      env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1' },
    });
    if (r.status === 0) { installed = true; break; }
    if (sources.length > 1) log(c.warn('  这个源没装上，换下一个'));
  }
  if (!installed) {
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

async function main() {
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
    kernelOk = await ensureKernel(findPython());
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

  setTimeout(() => {
    // 端口要在这一刻才读：外壳启动时可能因为 53888 被占用而避让到别的端口，
    // 提前算好的 url 会和真实监听端口不一致（新人照着旧地址打不开）。
    const cfg = require(path.join(ROOT, 'apps', 'shell', 'src', 'config.js'));
    const url = `http://${cfg.listenHost}:${cfg.listenPort}`;
    log('');
    log('  ' + c.ok('就绪') + '  ' + c.bold(url));
    log(c.dim('  数据目录  ' + path.relative(ROOT, cfg.dataDir)));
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

main().catch((e) => {
  log(c.err('  启动异常：' + ((e && e.message) || e)));
  process.exit(1);
});
