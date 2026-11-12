'use strict';
/**
 * 执行器启动层：跨平台起进程 + 解析各家 CLI 的事件流。
 * ============================================================
 * 改这一层的起因：codex 和 hermes 两个执行器都用
 *     spawn('/bin/sh', ['-c', `exec ${bin} ... `])
 * 起进程——而 `/bin/sh` 在 Windows 上不存在。也就是说在 Windows 上
 * 这两个执行器**从来没真正跑起来过**（报 ENOENT，被 onTool('✗ 启动失败') 吞掉）。
 *
 * 这一层的三条原则：
 *   1. 默认直接 spawn(exe, argv)，不经 shell——不存在的 shell 不会成为故障点，
 *      也不会有引号/注入问题。
 *   2. 只有 Windows 的 .cmd/.bat 这种"本质是批处理"的 shim 才退回 cmd.exe，
 *      且调用方应尽量用 --query-file 之类把长文本挪出命令行。
 *   3. 事件解析写成纯函数，能被单测覆盖——不需要真的装 codex/hermes。
 */

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';

/** 在 PATH 里解析可执行文件的绝对路径；解析不到就原样返回。 */
function resolveBin(name) {
  if (!name) return name;
  if (name.includes('/') || name.includes('\\')) {
    try { if (fs.existsSync(name)) return name; } catch {}
    const exe = name.replace(/\.(cmd|bat)$/i, '.exe');
    try { if (fs.existsSync(exe)) return exe; } catch {}
    // 路径不存在时退化到 PATH 查找。config 里 codex 的默认值是
    // ~/.npm-global/bin/codex（POSIX 布局），在 Windows 上根本不存在——
    // 老实现会原样交给 /bin/sh 然后失败，这里补一次兜底。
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
    // 配置的默认路径（如 ~/.npm-global/bin/codex）在本机不存在时，
    // 和 resolveBin 一样退回 PATH 找同名命令，而不是直接判死。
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

/**
 * 跨平台起进程。
 * @returns {ChildProcess}
 */
function spawnTool(exe, args, opts = {}) {
  const options = {
    cwd: opts.cwd,
    env: opts.env || process.env,
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  };
  if (IS_WIN && isShim(exe)) {
    const line = [exe, ...args].map(winQuote).join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], options);
  }
  return spawn(exe, args, options);
}

/* ============================================================
 * Hermes
 *
 * 老实现的问题（三条，每条都致命）：
 *   1. `spawn('/bin/sh', ...)` —— Windows 上不存在，直接 ENOENT；
 *   2. `hermes -z <prompt> --stream` —— `-z` 根本没有 `--stream` 选项
 *      （文档里 `-z` 只接 -m / --provider / --usage-file），argparse 会以 2 退出；
 *   3. 就算跑通，`-z` 的契约是"只输出最终文本"，stdout 没有工具事件——
 *      前端只会看到一个长时间的"正在思考"，一张工具卡都不会有。
 *
 * 新实现：`hermes chat --query-file <tmp> --format stream-json --quiet`
 *   - `--query-file`：prompt 不进命令行，中文/引号/换行零转义；
 *   - `--format stream-json`：逐行 JSON，含 text / tool_use / tool_result / result；
 *   - `--quiet`：屏掉 banner 与工具预览（结构化事件已经够了）；
 *   - `--source nova`：别把 Nova 发起的 run 混进用户自己的 hermes 会话列表。
 * ============================================================ */

function buildHermesArgv({ bin, queryFile, model, source = 'nova', provider } = {}) {
  if (!bin) throw new Error('buildHermesArgv 需要 bin');
  if (!queryFile) throw new Error('buildHermesArgv 需要 queryFile');
  const args = ['chat', '--query-file', queryFile, '--format', 'stream-json', '--quiet'];
  if (source) args.push('--source', String(source));
  if (provider) args.push('--provider', String(provider));
  if (model) args.push('--model', String(model));
  return { exe: bin, args };
}

/** 把 hermes 的 prompt 落到临时文件（--query-file 用），返回路径。 */
function writeQueryFile(prompt, tag = 'hermes') {
  const dir = os.tmpdir();
  const name = `nova-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.txt`;
  const p = path.join(dir, name);
  fs.writeFileSync(p, String(prompt == null ? '' : prompt), 'utf8');
  return p;
}

/**
 * 解析 hermes 的一行 stream-json。
 * @returns {{kind:string, [k:string]:any}} kind ∈ delta|tool_start|tool_result|result|session|log|ignore
 */
function parseHermesEvent(line) {
  const raw = String(line || '').trim();
  if (!raw) return { kind: 'ignore' };
  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    // 非 JSON 行：当作日志（不塞进正文，避免污染回答）
    return { kind: 'log', text: raw };
  }
  if (!evt || typeof evt !== 'object') return { kind: 'ignore' };
  switch (evt.type) {
    case 'system':
      return evt.subtype === 'init'
        ? { kind: 'session', sessionId: evt.session_id || '', model: evt.model || '' }
        : { kind: 'ignore' };
    case 'text':
      return { kind: 'delta', text: String(evt.text || '') };
    case 'tool_use':
      return { kind: 'tool_start', name: String(evt.name || 'tool'), input: evt.input };
    case 'tool_result':
      return {
        kind: 'tool_result',
        name: String(evt.name || 'tool'),
        output: typeof evt.output === 'string' ? evt.output : JSON.stringify(evt.output ?? ''),
        isError: !!evt.is_error,
        durationMs: evt.duration_ms,
      };
    case 'result':
      return {
        kind: 'result',
        exitCode: typeof evt.exit_code === 'number' ? evt.exit_code : 0,
        text: String(evt.text || ''),
        tokens: evt.tokens || null,
        durationMs: evt.duration_ms,
        error: evt.error || null,
        replayGap: !!evt.replay_gap,
      };
    default:
      return { kind: 'ignore', type: evt.type };
  }
}

/** 逐行切 buffer，返回 [lines, rest]。 */
function splitLines(buf) {
  const out = [];
  let rest = String(buf || '');
  let idx;
  while ((idx = rest.indexOf('\n')) >= 0) {
    out.push(rest.slice(0, idx));
    rest = rest.slice(idx + 1);
  }
  return [out, rest];
}

/* ============================================================
 * Codex
 *
 * 老实现是把整条命令拼成字符串交给 /bin/sh（Windows 没有）。
 * 改成 argv 数组：沙箱配置用 `-c key=value` 两个独立参数，不再需要引号，
 * prompt 作为最后一个位置参数。
 * ============================================================ */

function buildCodexArgv({ bin, sandbox = 'workspace-write', network = true, resumeId, prompt } = {}) {
  if (!bin) throw new Error('buildCodexArgv 需要 bin');
  const args = [];
  if (resumeId) args.push('exec', 'resume', '--json', '--skip-git-repo-check');
  else args.push('exec', '--json', '--skip-git-repo-check');
  if (sandbox === 'off') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else {
    args.push('-c', `sandbox_mode="${sandbox}"`,
      '-c', 'approval_policy="never"',
      '-c', `sandbox_workspace_write.network_access=${network === false ? 'false' : 'true'}`);
  }
  if (resumeId) args.push(String(resumeId));
  args.push(String(prompt == null ? '' : prompt));
  return { exe: bin, args };
}

/* ============================================================
 * dsh（DeepSeek Harness，经宿主 dsh-agent-http 的 SSE）
 *
 * 服务端目前只保证 delta / tool / done 三类事件；结构化工具事件各家字段名不同
 * （tool_call / toolCall / tool_use），所以这里统一归一成一种形状，
 * 让上层渲染工具卡。拿到不认识的事件就忽略，绝不把未知对象塞进正文。
 * ============================================================ */

function parseDshEvent(obj) {
  if (!obj || typeof obj !== 'object') return { kind: 'ignore' };
  if (obj.delta) return { kind: 'delta', text: String(obj.delta) };
  if (obj.done) {
    return {
      kind: 'done',
      code: typeof obj.code === 'number' ? obj.code : 0,
      elapsed: obj.elapsed,
    };
  }
  const raw = obj.tool_call || obj.toolCall || obj.tool_use;
  if (raw) {
    const t = typeof raw === 'object' ? raw : { name: String(raw) };
    const name = t.name || t.tool || 'tool';
    const input = t.input || t.arguments || t.args;
    const output = t.output ?? t.result;
    return {
      kind: 'tool',
      tool: name,
      id: t.id,
      args: input ? (typeof input === 'string' ? input : JSON.stringify(input)) : '',
      output: output == null ? '' : String(output),
      status: t.status || (output == null ? 'running' : 'done'),
    };
  }
  if (obj.tool) return { kind: 'tool', tool: String(obj.tool), status: 'done' };
  return { kind: 'ignore' };
}

module.exports = {
  IS_WIN,
  resolveBin,
  probeBin,
  explainSpawnError,
  isShim,
  winQuote,
  spawnTool,
  buildHermesArgv,
  writeQueryFile,
  parseHermesEvent,
  splitLines,
  buildCodexArgv,
  parseDshEvent,
};
