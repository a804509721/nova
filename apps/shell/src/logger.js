// ============================================================
// Nova — 落盘日志
//
// 为什么需要（真实故障）：崩溃之后 data/nova-err.log 是 0 字节，
// 唯一能看的东西是启动时重定向的 .run.log，而它只在有人手动跑 start.js 时才有。
// 双击桌面端起来的那份进程，崩了连一行字都不留——「崩了不知道为啥」的根因。
//
// 职责：
//   1. 控制台照旧打印（开发时还是看终端）
//   2. 同时按天写 data/logs/nova-YYYY-MM-DD.log（JSONL，一行一条）
//   3. 单文件超过上限轮转为 .1，只留一代 —— 不做这个，长期跑一定吃满盘
//
// 铁律：日志模块自己绝不能抛。写不进去就退回只打印，
// 否则「为了记日志把服务记死」比不记日志更糟。
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

function dayKey(d) {
  const x = d instanceof Date ? d : new Date(d);
  const p = (n) => String(n).padStart(2, '0');
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
}

function createLogger(opts) {
  const o = opts || {};
  const logDir = o.logDir;
  const minLevel = LEVELS[o.level] || LEVELS.info;
  const maxBytes = Number(o.maxBytes) || DEFAULT_MAX_BYTES;
  const prefix = o.prefix || 'nova';

  let dirOk = false;
  let written = 0;      // 当前文件已写字节，用于判断轮转（不每次 stat，开销太大）
  let curFile = '';
  let broken = false;   // 写盘彻底不可用后不再重试，避免每条日志都抛一次

  function fileFor(now) {
    return path.join(logDir, `${prefix}-${dayKey(now)}.log`);
  }

  function ensureDir() {
    if (dirOk) return true;
    if (!logDir) return false;
    try { fs.mkdirSync(logDir, { recursive: true }); dirOk = true; return true; }
    catch { return false; }
  }

  function rotateIfNeeded(file, lineLen) {
    if (!written) {
      // 首次写：把已有文件的体积接上，否则重启后计数器从 0 开始，永远不轮转
      try { written = fs.statSync(file).size; } catch { written = 0; }
    }
    if (written + lineLen <= maxBytes) return;
    try {
      const old = file + '.1';
      try { fs.unlinkSync(old); } catch {}
      fs.renameSync(file, old);
    } catch {}
    written = 0;
  }

  function write(level, msg, meta) {
    const lv = LEVELS[level] || LEVELS.info;
    if (lv < minLevel) return;
    if (broken || !ensureDir()) return;
    const now = new Date();
    // 终端里的 ANSI 颜色写进文件就是一堆 \u001b[32m，人肉看日志时很碍事
    const clean = String(msg).replace(/\u001b\[[0-9;]*m/g, '');
    const rec = { at: now.toISOString(), level, pid: process.pid, msg: clean };
    if (meta && typeof meta === 'object') {
      // 只留可序列化的浅层字段，深度对象（req/res/error）自己带 stack/message
      for (const k of Object.keys(meta)) {
        const v = meta[k];
        if (v === undefined) continue;
        if (v instanceof Error) { rec[k] = { message: v.message, stack: v.stack }; continue; }
        try { JSON.stringify(v); rec[k] = v; } catch { rec[k] = String(v); }
      }
    }
    let line;
    try { line = JSON.stringify(rec) + '\n'; } catch { return; }
    try {
      const file = fileFor(now);
      if (file !== curFile) { curFile = file; written = 0; }
      rotateIfNeeded(file, Buffer.byteLength(line));
      fs.appendFileSync(file, line, 'utf8');
      written += Buffer.byteLength(line);
    } catch {
      // 盘满 / 权限没了：本进程内不再尝试，日志功能整体降级，但服务继续跑
      broken = true;
    }
  }

  // 把 console.* 接一份到文件。任何一条 console 输出都顺手落盘，
  // 这样「哪天崩了」至少有一段启动日志和最后几条错误。
  let teed = false;
  function teeConsole() {
    if (teed) return;
    teed = true;
    const map = { log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug' };
    for (const name of Object.keys(map)) {
      const orig = console[name] && console[name].bind(console);
      if (!orig) continue;
      console[name] = (...args) => {
        // 先打印（终端行为完全不变），再落盘；落盘出错不影响打印
        try { orig(...args); } catch {}
        const msg = args.map((a) => {
          if (typeof a === 'string') return a;
          if (a instanceof Error) return a.stack || a.message;
          try { return JSON.stringify(a); } catch { return String(a); }
        }).join(' ');
        write(map[name], msg);
      };
    }
    // 进程异常退出时，stderr 里可能是 napi / 子进程的原生错误，也接一份
    process.on('uncaughtExceptionMonitor', (err, origin) => {
      write('error', `uncaughtExceptionMonitor(${origin}): ${(err && err.message) || err}`, { stack: err && err.stack });
    });
  }

  function latestFile() { return curFile || fileFor(new Date()); }

  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
    write, teeConsole, logDir, latestFile,
    get broken() { return broken; },
  };
}

module.exports = { createLogger, dayKey, LEVELS };
