'use strict';
// ============================================================
// Nova — 内核入口解析
//
// 干什么：决定「用哪个可执行文件、带什么参数」启动 nova-acp 内核。
//
// 为什么需要单独一层（真实故障）：
//   npm run kernel:install 会在 kernel/.venv/Scripts 生成 nova-acp.exe 垫片。
//   某些环境里这个垫片**存在但exec 会被系统拒绝**——实测：
//       nova-kernel initialize 失败: [WinError 5] 拒绝访问。: 'C:\Users\xxx/.nova'
//   文件明明在（existsSync=true、可用性探测也过），一 spawn 就挂。
//   于是「看起来装好了、一用就报错」，比没装还难查。
//
// 解法：不把赌注押在垫片上。仓库自带 scripts/run-acp.py——
//   用任意 Python ≥3.10 直接跑 `python scripts/run-acp.py`，
//   依赖从 kernel/.venv 的 site-packages 里挂载（见该脚本），
//   不依赖 .exe 垫片，也不要求 pip install -e 成功。
//
// 解析顺序（先能跑，再讲究）：
//   1. NOVA_ACP_BIN / NOVA_ACP_ARGS 显式指定 → 完全听用户的
//   2. scripts/run-acp.py + 一个真的能跑起来的 Python
//   3. kernel/.venv 里的 nova-acp(.exe) 垫片
//   4. 裸命令 nova-acp（交给 PATH）
//
// 探测只在第一次需要时做一次并缓存（延迟 getter），
// 不在 require 阶段起子进程，避免拖慢测试和纯 HTTP 场景。
// ============================================================
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** 仓库根：apps/shell/src → 上三级 */
const ROOT_DIR = path.join(__dirname, '..', '..', '..');
const KERNEL_DIR = path.join(ROOT_DIR, 'kernel');
const RUN_ACP = path.join(ROOT_DIR, 'scripts', 'run-acp.py');

/** venv 里的 nova-acp 垫片（Windows / POSIX 两种布局） */
function venvAcp() {
  const cands = [
    path.join(KERNEL_DIR, '.venv', 'Scripts', 'nova-acp.exe'),
    path.join(KERNEL_DIR, '.venv', 'bin', 'nova-acp'),
  ];
  return cands.find(isFile) || '';
}

/** 能跑通 `import sys` 的 Python 候选；跑不通的不选（商店假壳会 exit 9009） */
function pythonCandidates() {
  const out = [];
  if (process.env.NOVA_PYTHON) out.push([process.env.NOVA_PYTHON]);
  // venv 自己的 python 优先（依赖最全），虽然垫片可能被拒，python 本体通常没问题
  out.push([path.join(KERNEL_DIR, '.venv', 'Scripts', 'python.exe')]);
  out.push([path.join(KERNEL_DIR, '.venv', 'bin', 'python')]);
  // DSH / 其它随包分发的 Python（本机没有系统 python 时的唯一来源）
  try {
    const dsh = path.join(os.homedir(), '.dsh', 'dsh-runtimes');
    for (const rt of fs.readdirSync(dsh)) {
      const p = path.join(dsh, rt, 'dependencies', 'python', IS_WIN ? 'python.exe' : 'bin/python');
      out.push([p]);
    }
  } catch {}
  out.push(['python'], ['python3'], ['py', '-3']);
  return out;
}

// undefined = 还没探测；null = 探测过但没有可用的；数组 = 结果。
// ⚠ 这个初始值必须是 undefined：写成 null 会让第一次调用直接命中缓存返回「没有」，
// 于是永远退回 .venv 垫片（实测踩过，日志里 how=venv-shim 就是这么来的）。
let _py;

function workingPython() {
  if (_py !== undefined) return _py;
  _py = null;
  for (const argv of pythonCandidates()) {
    if (argv.length === 1 && (argv[0].includes('/') || argv[0].includes('\\')) && !isFile(argv[0])) continue;
    try {
      const r = spawnSync(argv[0], [...argv.slice(1), '-c', 'import sys'], {
        stdio: 'ignore', timeout: 8000, windowsHide: true,
      });
      if (!r.error && r.status === 0) { _py = argv; break; }
    } catch {}
  }
  return _py;
}

let _entry = null;

/** @returns {{bin: string, args: string[], how: string}} */
function kernelEntry() {
  if (_entry) return _entry;

  const envBin = process.env.NOVA_ACP_BIN || '';
  if (envBin) {
    const raw = process.env.NOVA_ACP_ARGS || '';
    _entry = { bin: envBin, args: raw ? String(raw).split(/\s+/).filter(Boolean) : [], how: 'env:NOVA_ACP_BIN' };
    return _entry;
  }

  // 自带的 run-acp.py：不依赖 .exe 垫片，是这套环境的稳妥入口
  if (isFile(RUN_ACP)) {
    const py = workingPython();
    if (py) {
      _entry = { bin: py[0], args: [...py.slice(1), RUN_ACP], how: 'run-acp.py' };
      return _entry;
    }
  }

  const acp = venvAcp();
  if (acp) { _entry = { bin: acp, args: [], how: 'venv-shim' }; return _entry; }

  _entry = { bin: IS_WIN ? 'nova-acp.exe' : 'nova-acp', args: [], how: 'path' };
  return _entry;
}

module.exports = { kernelEntry, workingPython, RUN_ACP, ROOT_DIR, KERNEL_DIR };
