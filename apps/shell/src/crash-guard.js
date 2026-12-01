// ============================================================
// Nova — 崩溃守卫
//
// 解决三个具体问题（都是"崩了查不出来"的直接原因）：
//
//   1. 没记录。Node 22 里 unhandledRejection 默认是**抛出去弄死进程**，
//      而原来唯一的全局钩子在 plugin-loader 里，且只认插件代码栈。
//      外壳主流程里任何一个漏 catch 的 async 都是静默猝死。
//      → 这里在最早期装上钩子，把现场写到 data/crashes/。
//
//   2. 一次偶发异常就报废整个工作台。核心状态（会话、事件、检查点）全在磁盘上，
//      进程本身是薄壳，大部分异常之后照样能服务。
//      → uncaughtException 默认**记录并继续**，不进退出流程。
//
//   3. 真在崩循环里（同一个地方每秒挂一次）时，继续活着比死了更糟：
//      会话锁、重复消息、账单都会乱。→ 60 秒内 5 次即 exit(1)，
//      交给外层守护（桌面端 supervisor / systemd）重启，并留下退出原因。
//
// 退出原因写 data/last-exit.json，下次启动第一件事就是读它：
// 用户看到的"崩了"，我们要能在日志里回答"哪一次、什么错、活了几分钟"。
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');

const CRASH_WINDOW_MS = 60 * 1000;
const CRASH_LIMIT = 5;
const MAX_REPORTS = 30;

function isoStamp(d) {
  const x = d instanceof Date ? d : new Date(d);
  const p = (n) => String(n).padStart(2, '0');
  return `${x.getFullYear()}${p(x.getMonth() + 1)}${p(x.getDate())}-${p(x.getHours())}${p(x.getMinutes())}${p(x.getSeconds())}`;
}

function install(opts) {
  const o = opts || {};
  const config = o.config || {};
  const logger = o.logger;
  const dataDir = config.dataDir || path.join(__dirname, '..', '..', '..', 'data');
  const crashesDir = path.join(dataDir, 'crashes');
  const lastExitFile = path.join(dataDir, 'last-exit.json');
  const bootSeqFile = path.join(dataDir, 'boot-seq.json');
  const bootPrevFile = path.join(dataDir, 'boot-prev.json');
  let myBootSeq = 0;

  const state = {
    crashes: 0,          // 本进程生命周期内的异常次数
    lastCrashAt: 0,
    lastMessage: '',
    lastKind: '',
    recent: [],          // 最近几次 { at, kind, message }
    installed: false,
  };
  let snapshotFn = null;
  let exitHookInstalled = false;
  let exiting = false;

  /** 让上层挂一个"现场快照"回调（运行中的会话、内核进程数等），崩溃时一起落盘 */
  function setSnapshot(fn) { snapshotFn = typeof fn === 'function' ? fn : null; }

  function tailLines(file, n) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      return lines.slice(-n);
    } catch { return []; }
  }

  /** 收集崩溃现场：进程状态 + 最近事件 + 运行中的任务 */
  function collectContext() {
    const ctx = {
      uptimeSec: Math.round(process.uptime()),
      memory: (() => { try { const m = process.memoryUsage(); return { rssMB: Math.round(m.rss / 1048576), heapUsedMB: Math.round(m.heapUsed / 1048576) }; } catch { return null; } })(),
      node: process.version,
      platform: process.platform,
    };
    try { if (snapshotFn) ctx.snapshot = snapshotFn(); } catch (e) { ctx.snapshotError = String((e && e.message) || e); }
    // 最后 30 条事件：能看出崩之前正在跑什么
    try {
      const evFile = path.join(dataDir, 'events.jsonl');
      ctx.recentEvents = tailLines(evFile, 30).map((l) => {
        try { const e = JSON.parse(l); return { at: e.at, type: e.type, convId: e.convId, data: e.data }; } catch { return null; }
      }).filter(Boolean);
    } catch {}
    return ctx;
  }

  function pruneReports() {
    try {
      const files = fs.readdirSync(crashesDir).filter((f) => f.startsWith('crash-')).sort();
      for (const f of files.slice(0, Math.max(0, files.length - MAX_REPORTS))) {
        try { fs.unlinkSync(path.join(crashesDir, f)); } catch {}
      }
    } catch {}
  }

  /** 写一份崩溃报告；返回落盘路径（失败返回 null，但绝不再抛） */
  function writeReport(kind, err, extra) {
    const now = new Date();
    const report = {
      at: now.toISOString(),
      kind,
      message: (err && err.message) || String(err),
      stack: (err && err.stack) || null,
      code: err && err.code,
      extra: extra || null,
      context: collectContext(),
    };
    let file = null;
    try {
      fs.mkdirSync(crashesDir, { recursive: true });
      file = path.join(crashesDir, `crash-${isoStamp(now)}-${kind}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
      pruneReports();
    } catch { file = null; }
    return { report, file };
  }

  function note(kind, err, extra) {
    const msg = (err && err.message) || String(err);
    state.crashes++;
    state.lastCrashAt = Date.now();
    state.lastMessage = msg;
    state.lastKind = kind;
    state.recent.push({ at: state.lastCrashAt, kind, message: msg });
    if (state.recent.length > 20) state.recent.shift();

    const { file } = writeReport(kind, err, extra);
    if (logger) {
      logger.error(`[crash] ${kind}: ${msg}`, {
        stack: (err && err.stack) || null,
        report: file,
        crashesInWindow: countInWindow(),
      });
    }
    // 崩循环：记录完就退，交给守护进程重启。退之前写清楚原因。
    const inWindow = countInWindow();
    if (inWindow >= CRASH_LIMIT && !exiting) {
      exiting = true;
      state._exiting = true; // 让 exit 钩子别覆盖掉这条"崩循环"原因
      if (logger) logger.error(`[crash] ${CRASH_WINDOW_MS / 1000} 秒内 ${inWindow} 次异常，判定为崩循环，退出等守护进程重启`);
      writeLastExit(1, `crash-loop: ${kind}: ${msg}`, { crashReport: file });
      setTimeout(() => { try { process.exit(1); } catch {} }, 50);
    }
  }

  function countInWindow() {
    const since = Date.now() - CRASH_WINDOW_MS;
    return state.recent.filter((r) => r.at >= since).length;
  }

  function writeLastExit(code, reason, extra) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(lastExitFile, JSON.stringify({
        at: new Date().toISOString(),
        code,
        reason: reason || null,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        crashCount: state.crashes,
        bootSeq: myBootSeq,
        ...(extra || {}),
      }, null, 2), 'utf8');
    } catch {}
  }

  function readLastExit() {
    try { return JSON.parse(fs.readFileSync(lastExitFile, 'utf8')); } catch { return null; }
  }

  function readBootSeq() {
    try { return Number(JSON.parse(fs.readFileSync(bootSeqFile, 'utf8')).seq) || 0; } catch { return 0; }
  }

  /** G5-M1.5：判断上一次运行是否异常结束。
   *
   * 主判据（at 比对）：上次启动标记（boot-prev.json）的时间晚于最后退出记录
   * 的时间（或退出记录不存在）→ 那次运行没写过退出记录 → SIGKILL / 断电。
   * SIGKILL 的难点在于死亡瞬间写不了文件，所以必须靠「启动标记轮换」来留痕。
   * 次判据：有退出记录但 code 非 0 且不是 signal 优雅停机 → 异常（如 crash-loop）。
   */
  function detectPreviousCrash() {
    const exit = readLastExit();
    const prevBoot = (() => { try { return JSON.parse(fs.readFileSync(bootPrevFile, 'utf8')); } catch { return null; } })();
    if (prevBoot && prevBoot.at) {
      const prevBootAt = Date.parse(prevBoot.at) || 0;
      const exitAt = exit && exit.at ? Date.parse(exit.at) || 0 : 0;
      if (!exitAt || exitAt < prevBootAt) {
        return { crashed: true, kind: 'killed-or-power-loss', prevExit: exit };
      }
      const abnormal = Number(exit.code || 0) !== 0 && !/^signal /i.test(exit.reason || '');
      return { crashed: abnormal, kind: exit.reason || ('exit ' + exit.code), prevExit: exit };
    }
    if (!exit) return { crashed: false, firstBoot: myBootSeq <= 1 };
    const abnormal = Number(exit.code || 0) !== 0 && !/^signal /i.test(exit.reason || '');
    return { crashed: abnormal, kind: exit.reason || ('exit ' + exit.code), prevExit: exit };
  }

  function installHooks() {
    if (state.installed) return;
    state.installed = true;

    // ⚠ 顺序很重要：plugin-loader 也装了同两个钩子（见 plugin-loader.js）。
    // 它只处理插件代码栈，非插件的走 console.error + exitCode=1。
    // 两个钩子并存时 Node 会依次调用，互不干扰 —— 我们这条负责落盘。
    process.on('uncaughtException', (err, origin) => {
      note('uncaughtException', err, { origin });
      // 不退出：核心状态在磁盘，进程是薄壳，多数异常之后照样能服务。
      // 只有在 60 秒内反复崩（见 note 里的 CRASH_LIMIT）才退。
    });

    process.on('unhandledRejection', (reason) => {
      const err = reason instanceof Error ? reason : new Error(String(reason));
      note('unhandledRejection', err);
    });

    if (!exitHookInstalled) {
      exitHookInstalled = true;
      // 正常退出也留原因（用户点重启 / systemd 停服务 / 我们自己 exit）
      process.on('exit', (code) => {
        if (state._exiting) return;
        writeLastExit(code, state.crashes ? `exit after ${state.crashes} crash(es)` : 'normal');
      });
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        try {
          process.on(sig, () => {
            state._exiting = true;
            writeLastExit(0, `signal ${sig}`);
            // 不自己 process.exit：交给原有 handler（终端 Ctrl+C 的默认行为）
          });
        } catch {}
      }
    }
  }

  function stats() {
    return {
      crashes: state.crashes,
      crashesInWindow: countInWindow(),
      lastCrashAt: state.lastCrashAt || null,
      lastMessage: state.lastMessage || null,
      lastKind: state.lastKind || null,
      lastExit: readLastExit(),
      crashesDir,
    };
  }

  const api = { install: installHooks, setSnapshot, stats, writeReport, readLastExit, writeLastExit, detectPreviousCrash };
  // 建好即装：调用方拿到的就该是"已经在守着的"对象。
  // （踩过：工厂只返回 api 而不装钩子，验收脚本里一个 rejection 就把进程带走了。）
  // G5-M1.5：启动标记轮换——旧标记存进 boot-prev.json（供强杀判定），
  // 再写本次启动序号。退出记录带 bootSeq + 本次序号自增。
  try {
    const oldBoot = fs.readFileSync(bootSeqFile, 'utf8');
    if (oldBoot) fs.writeFileSync(bootPrevFile, oldBoot, 'utf8');
  } catch {}
  try {
    myBootSeq = readBootSeq() + 1;
    fs.writeFileSync(bootSeqFile, JSON.stringify({ seq: myBootSeq, at: new Date().toISOString(), pid: process.pid }), 'utf8');
  } catch {}
  installHooks();
  return api;
}

module.exports = { install, CRASH_LIMIT, CRASH_WINDOW_MS, MAX_REPORTS };
