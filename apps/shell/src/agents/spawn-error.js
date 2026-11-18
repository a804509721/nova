'use strict';
/**
 * 执行器启动辅助层：二进制定位、可用性探测、spawn 报错翻译。
 * ============================================================
 * 这些函数与具体 agent 无关，本机执行（nova-kernel 适配器）与
 * 可用性预检（/api/models、firstAvailableAgent）都要用。
 *
 * 与 `apps/shell/agent-node/lib/streams.js` 的同名实现是**故意重复**的两份：
 * 远程节点的设计前提是"整个文件夹拷到别的机器上跑"，不能 require 主仓路径。
 * `tests/stream-parity.test.js` 会逐函数比对两边输出，改这里必须同步改那边。
 *
 * 原则：
 *   1. 探测只用 fs（probeBin），不起子进程——受限环境里探测本身不会被沙箱拒。
 *   2. 报错要翻译成人话 + 下一步动作，不是裸的 "spawn EPERM"。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const IS_WIN = process.platform === 'win32';

/** 在 PATH 里解析可执行文件的绝对路径；解析不到就原样返回。 */
function resolveBin(name) {
  if (!name) return name;
  if (name.includes('/') || name.includes('\\')) {
    try { if (fs.existsSync(name)) return name; } catch {}
    const exe = name.replace(/\.(cmd|bat)$/i, '.exe');
    try { if (fs.existsSync(exe)) return exe; } catch {}
    // 路径不存在时退化到 PATH 查找：配置里可能写着其它平台的默认绝对路径
    // （如 ~/.npm-global/bin/xxx），在本机根本不存在。
    name = path.basename(name).replace(/\.(cmd|bat|exe)$/i, '');
  }
  try {
    const out = execFileSync(IS_WIN ? 'where' : 'which', [name], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    const found = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!found.length) return name;
    // 优先 .exe：直接 spawn 比经 cmd.exe 稳得多
    const exe = found.find(p => /\.exe$/i.test(p));
    return exe || found[0];
  } catch {
    return name;
  }
}

/**
 * 纯 fs 探测可执行文件是否存在（不起子进程）。
 * 与 resolveBin 同一套语义：显式路径先看存不存在，不存在退化成 PATH 找 basename。
 * 为什么不用 resolveBin + spawn 试跑：探测发生在每次 /api/models 请求里，
 * 既不能慢，也不能在受限环境里因为"起进程被拒"而误报/抛错——
 * 文件在不在，statSync 说了算。
 */
function probeBin(name) {
  if (!name) return false;
  const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  let base = String(name);
  if (base.includes('/') || base.includes('\\')) {
    if (isFile(base)) return true;
    const exe = base.replace(/\.(cmd|bat)$/i, '.exe');
    if (exe !== base && isFile(exe)) return true;
    // 配置的默认路径在本机不存在时，和 resolveBin 一样退回 PATH 找同名命令，
    // 而不是直接判死。
    base = path.basename(base).replace(/\.(cmd|bat|exe)$/i, '');
    if (!base) return false;
  }
  const dirs = String(process.env.PATH || '').split(IS_WIN ? ';' : ':').filter(Boolean);
  const exts = IS_WIN
    ? ['', ...String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const d of dirs) {
    for (const e of exts) {
      if (isFile(path.join(d, base + e))) return true;
    }
  }
  return false;
}

/**
 * 把 spawn 错误翻译成人话 + 下一步动作。
 * 起因：界面上直接甩「spawn EPERM」，用户只能看到天书（实测截图：一屏 ✗）。
 * 错误码就三种常见情况，每种都给出用户能执行的动作。
 */
function explainSpawnError(name, err) {
  const code = (err && err.code) || '';
  const raw = (err && err.message) || String(err || '');
  if (code === 'ENOENT') {
    return `${name} 启动失败：本机没有找到 ${name}（ENOENT）。请先安装它，或在「设置 → Agent」把可执行文件指到绝对路径`;
  }
  if (code === 'EPERM' || code === 'EACCES') {
    return `${name} 启动失败：系统拒绝启动 ${name}（${code}），通常是没安装或被安全策略/沙箱拦截。可先切换到其它已安装的 Agent（如 nova-kernel）继续`;
  }
  return `${name} 启动失败：${raw}`;
}

function isShim(p) { return /\.(cmd|bat)$/i.test(String(p || '')); }

/** Windows 命令行参数加引号（只在不得不走 cmd.exe 时用）。 */
function winQuote(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[ \t"&|<>^()%!]/.test(s)) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}

module.exports = {
  resolveBin,
  probeBin,
  explainSpawnError,
  isShim,
  winQuote,
};
