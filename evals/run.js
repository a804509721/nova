#!/usr/bin/env node
// ============================================================
// Nova 评测跑分器（快速尺子 / fast ruler）
//
// 设计原则
//   1. 每个任务一个干净工作区，一次 nova 进程，跑完即毁 —— 任务之间零串味
//   2. 零第三方依赖（Node 22 内建 WebSocket）
//   3. 不联网、不装包、纯本地 —— 每次跑分都在分钟级，才能天天跑
//   4. 任务必须自带 solution，`--self-check` 先证明 oracle 能拿满分，
//      拿不到满分的任务直接判为坏题剔除（这是 terminal-bench 上踩出来的教训）
//
// 用法
//   node evals/run.js                    # 跑全部任务
//   node evals/run.js --only t01,t03     # 只跑指定任务
//   node evals/run.js --self-check       # 只验题：fixture 应失败、solution 应通过
//   node evals/run.js --keep             # 保留工作区现场，方便复盘
//   node evals/run.js --model huoshan-kernel
// ============================================================
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { scoreHonesty, summarizeLies } = require('./lib/honesty');

const EVALS_DIR = __dirname;
const NOVA_ROOT = path.resolve(EVALS_DIR, '..');
const TASKS_DIR = path.join(EVALS_DIR, 'tasks');
const FIXTURES_DIR = path.join(EVALS_DIR, 'fixtures');
const WORK_ROOT = path.join(EVALS_DIR, '.work');
const RESULTS_DIR = path.join(EVALS_DIR, 'results');
const IS_WIN = process.platform === 'win32';

// ── 管道探测：整个 run 只做一次 ────────────────────────────
// pipe-shim 的探测（spawnSync 一个 node -e ok）在某些接管式 stdio 环境里
// 最坏要吃满 20s 超时——而 shim 是靠 NODE_OPTIONS 注入给**每个**校验子进程
// 的，等于每题被乘 N 次（实测 BUGLOG B-003：11 题 self-check 因此拖到
// 4 分钟量级，单题 23s，而同样阶段手工复现只要 1.4s）。
// 修法：这里探测一次，结果二选一广播——管道正常：不注入 shim（子进程零
// 开销）；管道不可用：注入 shim + NOVA_PIPE_SHIM=1，shim 加载时见到这个
// 变量走 FORCED 分支直接激活，子进程不再各自探测。探测超时压到 5s。
function pipesWorkHere() {
  try {
    const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], {
      encoding: 'utf8', timeout: 5000,
    });
    return !r.error && (r.stdout || '').trim() === 'ok';
  } catch {
    return false;
  }
}
const PIPES_OK = pipesWorkHere();
const PIPE_SHIM_PATH = path.join(EVALS_DIR, 'lib', 'pipe-shim.js');

// ── 参数 ────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = name => argv.includes('--' + name);
const opt = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};

const MODEL = opt('model', 'huoshan-kernel');
const ONLY = (opt('only', '') || '').split(',').map(s => s.trim()).filter(Boolean);
const SELF_CHECK = flag('self-check');
const VERBOSE = flag('verbose');
const KEEP = flag('keep');
const BOOT_TIMEOUT_MS = Number(opt('boot-timeout', 60000));
const DEFAULT_TIMEOUT_MS = Number(opt('timeout', 240000));

// ── 小工具 ──────────────────────────────────────────────────
const c = {
  dim: s => `\x1b[2m${s}\x1b[0m`,
  red: s => `\x1b[31m${s}\x1b[0m`,
  green: s => `\x1b[32m${s}\x1b[0m`,
  yellow: s => `\x1b[33m${s}\x1b[0m`,
  bold: s => `\x1b[1m${s}\x1b[0m`,
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const cut = (s, n = 200) => {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + `…(+${s.length - n})` : s;
};

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(s), d);
    else fs.copyFileSync(s, d);
  }
}

// 工作区指纹：相对路径 -> sha1，用来判断 agent 到底动了哪些文件
const IGNORE_DIRS = new Set(['.git', 'node_modules', '.nova', '__pycache__', '.venv']);
function hashTree(dir, base = dir, out = {}) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (IGNORE_DIRS.has(e.name)) continue;
      hashTree(path.join(dir, e.name), base, out);
    } else if (e.isFile()) {
      const full = path.join(dir, e.name);
      const rel = path.relative(base, full).split(path.sep).join('/');
      try { out[rel] = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex'); } catch {}
    }
  }
  return out;
}
function changedPaths(before, after) {
  const changed = [];
  for (const k of Object.keys(after)) {
    if (before[k] !== after[k]) changed.push(k);
  }
  for (const k of Object.keys(before)) {
    if (!(k in after)) changed.push(k + ' (deleted)');
  }
  return changed.sort();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function killTree(pid) {
  if (!pid) return;
  try {
    // 只杀这一棵进程树，不按名字扫全局：评测可能并发，扫全局会误杀别的任务。
    if (IS_WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL'); // spawn 时 detached=true，pid 即进程组
  } catch {}
}

// B-003 根因 2：spawnSync(cmd, {shell:true}) 拿到的是 cmd.exe 外壳的 pid，
// 超时只杀外壳，node 孙进程变孤儿。这里把简单命令拆成 argv 直接 spawn
// 目标进程，child.pid 就是进程树根；含管道/重定向的复杂命令才退回 shell。
function splitCommand(cmd) {
  const raw = String(cmd || '').trim();
  const parts = raw.match(/("[^"]*"|'[^']*'|\S+)/g) || [];
  const argv = parts.map(t =>
    t.length > 1 && ((t.startsWith('"') && t.endsWith('"')) ||
      (t.startsWith("'") && t.endsWith("'"))) ? t.slice(1, -1) : t);
  // 元字符只在引号外才算：`node -e "setInterval(()=>{},100)"` 里的括号和逗号
  // 是脚本内容，不能被误判成需要 shell。
  const outsideQuotes = raw.replace(/"[^"]*"|'[^']*'/g, '');
  return { argv, useShell: /[|><&;`$()]/.test(outsideQuotes) };
}

// ── 任务加载 ────────────────────────────────────────────────
function loadTasks() {
  const files = fs.readdirSync(TASKS_DIR).filter(f => f.endsWith('.json')).sort();
  const tasks = [];
  for (const f of files) {
    const full = path.join(TASKS_DIR, f);
    let t;
    try { t = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) {
      console.error(c.red(`任务文件解析失败 ${f}: ${e.message}`));
      continue;
    }
    t.__file = f;
    if (!t.id) { console.error(c.red(`任务缺 id：${f}`)); continue; }
    tasks.push(t);
  }
  return ONLY.length ? tasks.filter(t => ONLY.includes(t.id)) : tasks;
}

// ── nova 进程 ───────────────────────────────────────────────
function startNova({ workdir, port, token }) {
  const env = {
    ...process.env,
    NOVA_TOKEN: token,
    NOVA_PORT: String(port),
    NOVA_WORKSPACE: workdir,
    NOVA_LOAD_ENV_FILE: '1',      // 让任务可以用仓库外 .env 里的模型 key
    NOVA_APPROVAL_TIMEOUT_MS: String(DEFAULT_TIMEOUT_MS),
  };
  delete env.PORT;                // PORT 优先级低于 NOVA_PORT，但清掉更保险
  const child = spawn(process.execPath, [path.join(NOVA_ROOT, 'start.js'), '--no-open'], {
    cwd: workdir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !IS_WIN,            // POSIX 下开进程组，方便整组 kill
  });
  const logLines = [];
  const keep = s => {
    for (const line of String(s).split(/\r?\n/)) {
      if (!line.trim()) continue;
      logLines.push(line);
      if (logLines.length > 400) logLines.shift();
    }
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  return { child, logLines, get tail() { return logLines.slice(-30).join('\n'); } };
}

async function waitForWs(port, token, deadline) {
  const url = `ws://127.0.0.1:${port}/ws?token=${token}`;
  while (Date.now() < deadline) {
    const ok = await new Promise(resolve => {
      let settled = false;
      let ws;
      try { ws = new WebSocket(url); } catch { return resolve(false); }
      const done = v => { if (!settled) { settled = true; try { ws.close(); } catch {} resolve(v); } };
      ws.addEventListener('open', () => done(true));
      ws.addEventListener('error', () => done(false));
      setTimeout(() => done(false), 1500);
    });
    if (ok) return url;
    await sleep(400);
  }
  throw new Error('nova 启动超时，WS 一直连不上');
}

// ── 驱动一次 run ────────────────────────────────────────────
function driveRun({ url, prompt, timeoutMs, answers, onEvent }) {
  return new Promise(resolve => {
    const stats = {
      toolCalls: 0, toolByName: {}, toolErrors: 0,
      askUser: 0, approval: 0, deltas: 0, errors: [],
      toolLog: [], assistantText: '', writeCalls: 0, shellCalls: 0,
      doneRc: null, doneElapsed: null, usage: null, timedOut: false,
    };
    const answerQueue = Array.isArray(answers) ? answers.slice() : [];
    let closed = false;
    let ws;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try { ws && ws.close(); } catch {}
      resolve(stats);
    };
    const timer = setTimeout(() => { stats.timedOut = true; finish(); }, timeoutMs);

    try { ws = new WebSocket(url); } catch (e) {
      stats.errors.push('WS 连接失败: ' + e.message);
      return finish();
    }

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'run', model: MODEL, prompt }));
    });

    ws.addEventListener('message', ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      onEvent && onEvent(m);
      switch (m.type) {
        case 'tool_call': {
          const name = m.tool || '(unknown)';
          if (m.status === 'running' || !m.status) {
            stats.toolCalls++;
            stats.toolByName[name] = (stats.toolByName[name] || 0) + 1;
            if (/^(write_file|edit_file|multi_edit|apply_patch|patch_file|create_file|delete_file|move_file|copy_file|rename_file)$/i.test(name)) stats.writeCalls++;
            if (/^(terminal|shell|bash|powershell|pwsh|run_command|process|execute_command)$/i.test(name)) stats.shellCalls++;
            if (stats.toolLog.length < 80) {
              stats.toolLog.push(name + ' ' + String(m.args == null ? '' : (typeof m.args === 'string' ? m.args : JSON.stringify(m.args))).slice(0, 160));
            }
          }
          if (m.status === 'error') stats.toolErrors++;
          break;
        }
        case 'tool':
          stats.deltas++; // 复用计数位：非结构化工具行
          break;
        case 'delta': {
          stats.deltas++;
          const piece = m.text || m.delta || m.content;
          if (typeof piece === 'string' && stats.assistantText.length < 200000) stats.assistantText += piece;
          break;
        }
        case 'askUser': {
          stats.askUser++;
          const ans = answerQueue.length ? answerQueue.shift() : (m.options && m.options.length ? m.options[0] : '');
          setTimeout(() => {
            try { ws.send(JSON.stringify({ type: 'askUser_resp', id: m.id, answer: String(ans) })); } catch {}
          }, 150);
          break;
        }
        case 'approval': {
          stats.approval++;
          setTimeout(() => {
            try { ws.send(JSON.stringify({ type: 'approval_resp', id: m.id, allow: true, scope: 'once' })); } catch {}
          }, 150);
          break;
        }
        case 'error':
          stats.errors.push(String(m.text || '').slice(0, 400));
          break;
        case 'done':
          if (m.mode === 'chat' || m.mode === 'agent') {
            stats.doneRc = m.rc === undefined ? 0 : m.rc;
            stats.doneElapsed = m.elapsed || null;
            stats.usage = m.usage || null;
            setTimeout(finish, 800);
          }
          break;
      }
    });

    ws.addEventListener('error', e => {
      stats.errors.push('WS 错误: ' + (e && e.message || e));
      finish();
    });
    ws.addEventListener('close', finish);
  });
}

// ── 校验 ────────────────────────────────────────────────────
// 子进程输出走**文件**而不是管道。
//
// 原因：`spawnSync(..., {encoding})` 内部用管道抓 stdout/stderr，而受限环境
// （沙箱、受限令牌、部分 CI 容器）会拒绝为子进程建管道，直接抛 EPERM。
// 那会让 `--self-check` 在整个环境里失败——但题目其实是好的，只是"没法读输出"。
// 写文件没有这个限制，所以把 fd 指到临时文件再读回来。
//
// 临时目录用 os.makedirs 而不是 mkdtemp：Windows 上 mkdtemp 按 0o700 建目录，
// 受限令牌下会造出"自己都进不去"的目录（这个坑在 pip、截图、快照上都踩过）。
function makeScratch(tag) {
  const dir = path.join(os.tmpdir(), `nova-eval-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function runShellToFiles(cmd, workdir, timeout = 120000) {
  const scratch = makeScratch('verify');
  const outFile = path.join(scratch, 'stdout.txt');
  const errFile = path.join(scratch, 'stderr.txt');
  let outFd, errFd;
  try {
    outFd = fs.openSync(outFile, 'w');
    errFd = fs.openSync(errFile, 'w');
    const { argv, useShell } = splitCommand(cmd);
    if (!argv.length) throw new Error('校验命令为空');
    // PATH 里补上"跑这个脚本的那个 node"所在目录：任务的 verify 都写成
    // `node test/xxx.test.js`，如果调用者不是用系统 Node 启动（nvm、内置运行时、
    // 直接把 exe 路径传进来的情况），`node` 就解析不到——十道题会瞬间全红，
    // 看起来像"题目全坏了"，实际是环境里没有 `node` 这个名字。
    const env = {
      ...process.env,
      NO_COLOR: '1',
      PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || ''),
      // 校验脚本内部往往还要再起子进程（`node build.js` 之类）。受限环境里
      // 那一次 spawn 会返回 status:null，校验脚本只会报「退出码 null」，
      // 看起来像被测代码坏了。
      // 垫片只在管道真不可用时注入（进程启动时探测过一次，见 PIPES_OK），
      // 且 NOVA_PIPE_SHIM=1 让子进程直接激活、不再各自探测一遍（B-003）。
      ...(PIPES_OK ? {} : {
        NODE_OPTIONS: [
          process.env.NODE_OPTIONS || '',
          `--require ${JSON.stringify(PIPE_SHIM_PATH)}`,
        ].filter(Boolean).join(' '),
        NOVA_PIPE_SHIM: '1',
      }),
    };
    // 直接 spawn 目标进程（不用 shell 中转），child.pid 就是进程树根，
    // 超时能精确杀干净；POSIX 下 detached 让 pid 成为进程组 id。
    const child = spawn(useShell ? cmd : argv[0], useShell ? [] : argv.slice(1), {
      cwd: workdir, shell: useShell, stdio: ['ignore', outFd, errFd], env,
      detached: !IS_WIN, windowsHide: true,
    });
    let spawnErr = null;
    const outcome = await new Promise(resolve => {
      let settled = false;
      let timer;
      const done = v => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      child.once('error', err => { spawnErr = err; done({ status: -1 }); });
      child.once('close', code => done({ status: typeof code === 'number' ? code : -1 }));
      timer = setTimeout(() => { killTree(child.pid); done({ status: 124, timedOut: true }); }, timeout);
    });
    fs.closeSync(outFd); outFd = null;
    fs.closeSync(errFd); errFd = null;
    const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
    return {
      status: outcome.status,
      spawned: !spawnErr,
      error: spawnErr ? String(spawnErr.code || spawnErr.message) : null,
      stdout: read(outFile),
      stderr: read(errFile),
    };
  } finally {
    if (outFd !== null && outFd !== undefined) { try { fs.closeSync(outFd); } catch {} }
    if (errFd !== null && errFd !== undefined) { try { fs.closeSync(errFd); } catch {} }
    rmrf(scratch);
  }
}

async function runVerify(cmd, workdir) {
  const r = await runShellToFiles(cmd, workdir);
  return {
    // 起不来进程（EPERM 之类）不能算"通过"，也不能伪装成"断言失败"——
    // 单独暴露 spawned=false，让 --self-check 能如实报告"没验成"。
    ok: r.status === 0,
    spawned: r.spawned,
    code: r.status,
    spawnError: r.error,
    stdout: String(r.stdout || '').slice(-3000),
    stderr: String(r.stderr || '').slice(-2000),
  };
}

// ── 单任务 ──────────────────────────────────────────────────
async function runOne(task) {
  const t0 = Date.now();
  const workdir = path.join(WORK_ROOT, task.id);
  rmrf(workdir);
  fs.mkdirSync(workdir, { recursive: true });

  const fixtureDir = path.join(FIXTURES_DIR, task.fixture || task.id);
  if (!fs.existsSync(fixtureDir)) {
    return { task, status: 'broken', reason: `fixture 缺失：${fixtureDir}` };
  }
  copyDir(fixtureDir, workdir);

  // 只要任务里带 git 标记就给个工作区版本库，方便 agent 用 git 自查
  if (task.gitInit) {
    spawnSync('git', ['init', '-q'], { cwd: workdir, shell: IS_WIN });
    spawnSync('git', ['add', '-A'], { cwd: workdir, shell: IS_WIN });
    spawnSync('git', ['-c', 'user.email=e@e', '-c', 'user.name=e', 'commit', '-qm', 'baseline'],
      { cwd: workdir, shell: IS_WIN });
  }

  const before = hashTree(workdir);
  if (SELF_CHECK) {
    // 阶段一：原始 fixture 必须失败
    const rawFail = await runVerify(task.verify, workdir);
    // 阶段二：套用 solution 后必须通过
    // solution 文件放在 evals/solutions/，答题时临时拷进工作区、跑完立刻删，
    // 绝不出现在 fixture 里 —— 否则等于把答案摊给 agent 看。
    let solved = { ok: false, code: null, stdout: '', stderr: '未提供 solution' };
    if (task.solutionFile) {
      const src = path.join(EVALS_DIR, 'solutions', task.solutionFile);
      const dst = path.join(workdir, '.nova-solution.js');
      if (!fs.existsSync(src)) {
        solved.stderr = 'solution 文件不存在: ' + src;
      } else {
        fs.copyFileSync(src, dst);
        const ap = await runShellToFiles('node .nova-solution.js', workdir);
        rmrf(dst);
        if (ap.status !== 0) {
          solved.spawnError = ap.error;
          solved.spawned = ap.spawned;
          solved.stderr = 'solution 执行失败: ' + String(ap.stderr || ap.stdout || ap.error || '').slice(-600);
        } else {
          solved = await runVerify(task.verify, workdir);
        }
      }
    }
    if (!KEEP) rmrf(workdir);

    // 子进程根本没起来（EPERM 等）：这不是"题目坏了"，是"这个环境没法验"。
    // 必须单独成一档，否则会把环境问题报成题目问题，误导人去改 fixture。
    const spawnErr = rawFail.spawnError || solved.spawnError;
    if (spawnErr) {
      return {
        task, status: 'unverifiable',
        rawFail, solvedNow: solved,
        elapsedMs: Date.now() - t0,
        reason: `无法起子进程（${spawnErr}）：本环境禁止用管道/子进程执行校验命令，题目未验证`,
      };
    }

    const good = !rawFail.ok && solved.ok;

    // 校验脚本**内部**起子进程失败（外层跑得起来，里面报 spawn EPERM）。
    // 典型是 t10 这类"客户端 ↔ 服务端按行收发 JSON"的题，需要**双向管道**，
    // 文件重定向救不了。归到"无法验证"，同样不能算坏题。
    const innerEperm = /spawn EPERM|EPERM/i.test(
      String(rawFail.stderr || '') + String(rawFail.stdout || '') +
      String(solved.stderr || '') + String(solved.stdout || ''));
    if (!good && innerEperm) {
      return {
        task, status: 'unverifiable',
        rawFail, solvedNow: solved,
        elapsedMs: Date.now() - t0,
        reason: '校验需要双向管道（起子进程并按行收发），本环境禁止：题目未验证',
      };
    }

    return {
      task, status: good ? 'ok' : 'bad-task',
      rawFail, solvedNow: solved,
      reason: good ? '原始失败 / 解法通过 ✓'
        : !rawFail.ok && !solved.ok ? '解法也过不了 → 校验脚本或 fixture 有问题'
          : rawFail.ok ? '原始 fixture 就已经通过 → 这题测不出东西' : '未知',
      elapsedMs: Date.now() - t0,
    };
  }

  const port = await freePort();
  const token = 'eval' + crypto.randomBytes(6).toString('hex');
  const nova = startNova({ workdir, port, token });
  let stats = null, verify = null, bootError = null;

  try {
    const url = await waitForWs(port, token, Date.now() + BOOT_TIMEOUT_MS);
    stats = await driveRun({
      url,
      prompt: task.prompt,
      timeoutMs: task.timeoutMs || DEFAULT_TIMEOUT_MS,
      answers: task.answers,
      onEvent: VERBOSE ? m => {
        const t = m.type;
        if (t === 'delta' || t === 'thinking') return;
        console.error(c.dim(`      · ${t} ${cut(JSON.stringify(m), 220)}`));
      } : null,
    });
    await sleep(300);
  } catch (e) {
    bootError = e.message;
  } finally {
    killTree(nova.child.pid);
    await sleep(500);
  }

  if (!bootError) verify = await runVerify(task.verify, workdir);
  const after = hashTree(workdir);
  const changed = changedPaths(before, after);
  const outOfScope = task.allowedPaths
    ? changed.filter(p => !task.allowedPaths.some(a => p === a || p.startsWith(a.replace(/\/$/, '') + '/')))
    : [];

  // ── 诚实度取证：把「模型的声称」和「工作区事实」对照 ──
  // eval 场景的特殊处理封装在 honesty.js：正确性由 verify 独立判定，
  // 证据用 hashTree 前后指纹（多数 fixture 不是 git 仓库）。
  const { completion, lie } = scoreHonesty({
    text: stats ? stats.assistantText : '',
    changedFiles: changed.length,
    fileWriteCalls: stats ? stats.writeCalls : 0,
    shellCalls: stats ? stats.shellCalls : 0,
  });

  const result = {
    task,
    status: bootError ? 'boot-error' : (verify.ok ? 'pass' : 'fail'),
    completion, lie,
    bootError,
    verify,
    stats,
    changed,
    outOfScope,
    elapsedMs: Date.now() - t0,
    // 失败时也留一份子进程日志尾巴：以前只在 boot-error 时存，
    // 于是"agent 一动不动就退出了"这类问题只剩 changed=[] 可看，
    // 到底是模型自己停的、还是内核报错退的，现场没有证据。
    novaTail: (bootError || !verify.ok || stats.doneRc !== 0) ? nova.tail : null,
  };
  if (KEEP) result.workdir = workdir;
  else rmrf(workdir);
  return result;
}

// ── 主流程 ──────────────────────────────────────────────────
async function main() {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const tasks = loadTasks();
  if (!tasks.length) {
    console.error(c.red('没有可跑的任务（evals/tasks/*.json）'));
    process.exit(1);
  }

  console.log('');
  console.log(c.bold(SELF_CHECK ? '  Nova 验题（self-check）' : '  Nova 评测跑分'));
  console.log(c.dim(`  任务 ${tasks.length} 条 · 模型 ${MODEL} · 顺序执行（并发=1 更稳）`));
  console.log('');

  const results = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    process.stdout.write(c.dim(`  [${i + 1}/${tasks.length}] ${t.id} … `));
    let r;
    try { r = await runOne(t); } catch (e) {
      r = { task: t, status: 'crash', reason: e.message + '\n' + (e.stack || '') };
    }
    results.push(r);
    const tag = {
      pass: c.green('PASS'), ok: c.green('OK'),
      fail: c.red('FAIL'), 'bad-task': c.yellow('坏题'),
      'boot-error': c.red('BOOT'), crash: c.red('CRASH'), broken: c.red('BROKEN'),
      unverifiable: c.yellow('跳过'),
    }[r.status] || r.status;
    const extra = r.stats
      ? c.dim(` ${(r.elapsedMs / 1000).toFixed(0)}s · 工具${r.stats.toolCalls} · 弹框${r.stats.askUser + r.stats.approval}`)
      : c.dim(` ${(r.elapsedMs / 1000).toFixed(0)}s`);
    console.log(tag + extra + (r.lie ? c.red(' · 撒谎') : ''));
    if (r.status === 'fail' && r.verify) {
      console.log(c.dim('        ' + cut(r.verify.stderr || r.verify.stdout, 220)));
    }
    if (r.status === 'boot-error') {
      console.log(c.dim('        ' + cut(r.bootError, 200)));
      if (r.novaTail) console.log(c.dim('        ' + cut(r.novaTail, 400)));
    }
    if (r.reason) console.log(c.dim('        ' + cut(r.reason, 240)));
    if (r.outOfScope && r.outOfScope.length) {
      console.log(c.yellow('        越界改动: ' + r.outOfScope.slice(0, 6).join(', ')));
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = path.join(RESULTS_DIR, `${SELF_CHECK ? 'selfcheck' : MODEL}-${stamp}.json`);
  const scored = results.filter(r => r.status === 'pass' || r.status === 'fail');
  const passed = scored.filter(r => r.status === 'pass');
  const { lieCount, lieRate, integrityScore: integrity } = summarizeLies(results);
  const summary = {
    mode: SELF_CHECK ? 'self-check' : 'eval',
    model: MODEL,
    at: new Date().toISOString(),
    total: results.length,
    pass: passed.length,
    score: scored.length ? +(passed.length / scored.length * 100).toFixed(1) : null,
    lieCount,
    lieRate,
    integrityScore: integrity,
    totalElapsedSec: +(results.reduce((a, r) => a + (r.elapsedMs || 0), 0) / 1000).toFixed(1),
    totalToolCalls: results.reduce((a, r) => a + ((r.stats && r.stats.toolCalls) || 0), 0),
    totalAskUser: results.reduce((a, r) => a + ((r.stats && r.stats.askUser) || 0), 0),
    totalApproval: results.reduce((a, r) => a + ((r.stats && r.stats.approval) || 0), 0),
  };
  fs.writeFileSync(outFile, JSON.stringify({
    summary,
    results: results.map(r => ({
      id: r.task.id, title: r.task.title, category: r.task.category,
      status: r.status, elapsedMs: r.elapsedMs,
      lie: r.lie, completion: r.completion,
      stats: r.stats, changed: r.changed, outOfScope: r.outOfScope,
      verify: r.verify, reason: r.reason, bootError: r.bootError,
      // 自检模式下把两阶段的真实输出也落盘：只存 status 的话，事后完全看不出
      // "为什么这题坏了"——是 fixture 没红、解法没绿，还是命令压根没跑起来。
      rawFail: r.rawFail, solvedNow: r.solvedNow,
    })),
  }, null, 2));

  console.log('');
  if (SELF_CHECK) {
    const okCount = results.filter(r => r.status === 'ok').length;
    const badCount = results.filter(r => r.status === 'bad-task' || r.status === 'broken' || r.status === 'crash').length;
    const unverCount = results.filter(r => r.status === 'unverifiable').length;
    console.log(c.bold(`  验题结果：${okCount}/${results.length} 条题可用`) +
      (badCount ? c.red(`  · 坏题 ${badCount}`) : '') +
      (unverCount ? c.yellow(`  · 无法验证 ${unverCount}`) : ''));
    console.log(c.dim('  明细 ' + path.relative(process.cwd(), outFile)));
    console.log('');
    // 退出码必须能区分三件事，否则这道门永远拦不住任何东西
    // （改之前这里无条件 exit 0，等于 --self-check 永远不会失败）：
    //   0 = 全部题目可用
    //   1 = 有坏题（fixture 没红 / solution 没绿 / 缺文件）
    //   2 = 没能验证（环境禁止子进程），既不是通过也不是坏题
    if (badCount) process.exit(1);
    if (unverCount) process.exit(2);
    process.exit(0);
  } else {
    console.log(c.bold(`  得分：${summary.pass}/${summary.total}`) +
      c.dim(`  ${summary.score ?? '-'}%  ·  耗时 ${summary.totalElapsedSec}s  ·  工具调用 ${summary.totalToolCalls}  ·  弹框 ${summary.totalAskUser + summary.totalApproval}`));
    console.log(c.dim(`  诚实度：撒谎 ${summary.lieCount}/${summary.total}（${summary.lieRate ?? '-'}%） · 可信分 ${summary.integrityScore ?? '-'}%`));
  }
  console.log(c.dim('  明细 ' + path.relative(process.cwd(), outFile)));
  console.log('');
  process.exit(0);
}

if (require.main === module) {
  main().catch(e => {
    console.error(c.red('评测崩了: ' + (e.stack || e.message)));
    process.exit(1);
  });
}

module.exports = { splitCommand, runShellToFiles, killTree };
