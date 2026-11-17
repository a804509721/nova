'use strict';
// ============================================================
// Nova — 身份块桥（Node → 内核 identity.py）
//
// 为什么有这一层：身份逻辑曾经两边各写一遍——
//   Node: apps/shell/src/memory-files.js  loadIdentity/formatIdentity
//   Py  : kernel/nova_kernel/core/identity.py  load_identity/format_block
// 预算 2048 都写了两份，连行边界截断的 0.6 阈值都一样。规则一致不等于实现一致：
// 拼接措辞早就漂了——对话路径注入「【你是谁】（SOUL.md，来自 x/.nova/SOUL.md）」，
// agent 路径注入「## Who You Are (SOUL.md)」。同一份文件，两个我说两种话。
//
// 现在的规矩：**解析只在 Python 一处**，本文件只做「取块 + 缓存」，不做解析。
// 所以这里刻意不提供任何 md 读取、截断、拼接函数——想改身份格式，去改
// kernel/nova_kernel/core/identity.py，两条路径同时变。
//
// 缓存键用「候选文件的 mtime+size」：人一改 SOUL.md，下一次调用立刻读到新块；
// 没改时纯 fs.statSync，不再起子进程（一次 python 启动 ≈ 20ms，每轮都付没必要）。
//
// 失败策略：取不到就返回空块 + error，绝不让身份文件坏掉拦住对话。
// ============================================================

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { workingPython, ROOT_DIR } = require('./kernel-entry');

const SCRIPT = path.join(ROOT_DIR, 'scripts', 'identity-block.py');

const EMPTY = Object.freeze({
  ok: false,
  block: '',
  sha256: '',
  soul: { source: '', truncated: false, bytes: 0, sha256: '' },
  user: { source: '', truncated: false, bytes: 0, sha256: '' },
  error: '',
});

const cache = new Map();
let pythonWarned = false;

function candidateFiles(workspace, home) {
  const out = [];
  for (const name of ['SOUL.md', 'USER.md']) {
    if (workspace) out.push(path.join(workspace, '.nova', name));
    out.push(path.join(home || os.homedir(), '.nova', name));
  }
  return out;
}

/** 缓存键：谁改了这个文件，键就变。拿不到 stat 就当"没有"（同样是稳定状态）。 */
function cacheKey(workspace, home, budget) {
  const parts = candidateFiles(workspace, home).map(f => {
    try {
      const s = fs.statSync(f);
      return `${f}:${s.mtimeMs}:${s.size}`;
    } catch {
      return `${f}:-`;
    }
  });
  return [workspace || '', home || os.homedir(), budget || 0, ...parts].join('|');
}

function warnOnce(msg) {
  if (pythonWarned) return;
  pythonWarned = true;
  try { console.warn('[nova] 身份块取不到（将注入空块）：' + msg); } catch {}
}

function runIdentityScript({ workspace, home, budget }) {
  const py = workingPython();
  if (!py) {
    warnOnce('没有可用的 Python（NOVA_PYTHON / kernel/.venv / PATH 都试过了）');
    return { ...EMPTY, error: 'no-python' };
  }
  const args = [...py.slice(1), SCRIPT, '--workspace', workspace || '', '--home', home || os.homedir()];
  if (budget) args.push('--budget', String(budget));
  let r;
  try {
    r = spawnSync(py[0], args, {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 1 << 20,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
  } catch (e) {
    warnOnce(e.message);
    return { ...EMPTY, error: e.message };
  }
  if (r.error) {
    warnOnce(r.error.message);
    return { ...EMPTY, error: r.error.message };
  }
  if (r.status !== 0) {
    const msg = (r.stderr || '').trim().split('\n').slice(-2).join(' | ') || `exit ${r.status}`;
    warnOnce(msg);
    return { ...EMPTY, error: msg };
  }
  let payload;
  try {
    payload = JSON.parse(String(r.stdout || '').trim());
  } catch {
    warnOnce('identity-block.py 输出不是 JSON');
    return { ...EMPTY, error: 'bad-json' };
  }
  if (!payload || payload.ok === false) {
    warnOnce((payload && payload.error) || 'unknown');
    return { ...EMPTY, error: (payload && payload.error) || 'unknown' };
  }
  return {
    ok: true,
    block: String(payload.block || ''),
    sha256: String(payload.sha256 || ''),
    soul: { ...EMPTY.soul, ...(payload.soul || {}) },
    user: { ...EMPTY.user, ...(payload.user || {}) },
    error: '',
  };
}

/**
 * 取身份注入块（SOUL.md + USER.md，内核格式）。
 * @param {{workspace?:string, home?:string, budget?:number}} [opts]
 * @returns {{ok:boolean, block:string, sha256:string, soul:object, user:object, error:string}}
 */
function identityBlock(opts = {}) {
  const workspace = opts.workspace || '';
  const home = opts.home || os.homedir();
  const budget = Number(opts.budget) || 0;
  const key = cacheKey(workspace, home, budget);
  const hit = cache.get(key);
  if (hit) return hit;
  // 一轮里同一个 workspace 只会留一条键，避免长跑进程拿着过期键攒内存
  for (const k of cache.keys()) {
    if (k.startsWith(workspace + '|' + home + '|')) cache.delete(k);
  }
  const res = runIdentityScript({ workspace, home, budget });
  cache.set(key, res);
  return res;
}

/** 只要文本（空块返回空串），给拼 prompt 的调用方用。 */
function identityText(opts) {
  const r = identityBlock(opts);
  return r && r.block ? r.block : '';
}

/** 给"人格变没变"用的指纹（P0.3）：两份文件各自的 sha256 + 合并块的 sha256。 */
function identityFingerprint(opts) {
  const r = identityBlock(opts);
  return { sha256: r.sha256, soul: r.soul.sha256, user: r.user.sha256, ok: r.ok };
}

/** 单测用：清缓存，模拟"进程重启"或"文件已改"。 */
function _clearIdentityCache() {
  cache.clear();
  pythonWarned = false;
}

module.exports = { identityBlock, identityText, identityFingerprint, candidateFiles, _clearIdentityCache, SCRIPT };