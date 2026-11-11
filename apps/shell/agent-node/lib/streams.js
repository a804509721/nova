'use strict';
/**
 * 远程节点的进程启动层（**故意自带一份实现**）。
 *
 * 为什么不 require 主仓的 `../../src/agents/exec.js`：本目录的设计前提是
 * "整个文件夹拷到目标机器上跑"（见 README 部署第 1 步）。一旦依赖主仓路径，
 * 拷过去就散架。所以这里保留一份实现——但两份必须行为一致，否则远程节点和
 * 本机执行器会悄悄跑出两种结果。
 *
 * 一致性由 `tests/stream-parity.test.js` 保证：它同时加载本文件与
 * `apps/shell/src/agents/exec.js`，逐函数对比输出。**改这里必须改那边**，
 * 反之亦然；测试会拦住你。
 *
 * 与主仓相同的三个原则：
 *   1. 默认直接 spawn(exe, argv)，不经 shell（Windows 没有 /bin/sh）；
 *   2. 只有 .cmd/.bat shim 才退回 cmd.exe；
 *   3. 事件解析是纯函数，可单测。
 */

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';

function resolveBin(name) {
  if (!name) return name;
  if (name.includes('/') || name.includes('\\')) {
    try { if (fs.existsSync(name)) return name; } catch {}
    const exe = name.replace(/\.(cmd|bat)$/i, '.exe');
    try { if (fs.existsSync(exe)) return exe; } catch {}
    name = path.basename(name).replace(/\.(cmd|bat|exe)$/i, '');
  }
  try {
    const out = execFileSync(IS_WIN ? 'where' : 'which', [name], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    const found = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!found.length) return name;
    return found.find(p => /\.exe$/i.test(p)) || found[0];
  } catch {
    return name;
  }
}

/**
 * 把 spawn 错误翻译成人话 + 下一步动作（与主仓 src/agents/exec.js 逐字一致，
 * 两边由 tests/stream-parity.test.js 钉住对等性）。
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

function winQuote(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[ \t"&|<>^()%!]/.test(s)) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function spawnTool(exe, args, opts = {}) {
  const options = {
    cwd: opts.cwd, env: opts.env || process.env,
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'], windowsHide: true,
  };
  if (IS_WIN && isShim(exe)) {
    const line = [exe, ...args].map(winQuote).join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], options);
  }
  return spawn(exe, args, options);
}

function buildHermesArgv({ bin, queryFile, model, source = 'nova', provider } = {}) {
  if (!bin) throw new Error('buildHermesArgv 需要 bin');
  if (!queryFile) throw new Error('buildHermesArgv 需要 queryFile');
  const args = ['chat', '--query-file', queryFile, '--format', 'stream-json', '--quiet'];
  if (source) args.push('--source', String(source));
  if (provider) args.push('--provider', String(provider));
  if (model) args.push('--model', String(model));
  return { exe: bin, args };
}

function writeQueryFile(prompt, tag = 'node') {
  const name = `nova-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.txt`;
  const p = path.join(os.tmpdir(), name);
  fs.writeFileSync(p, String(prompt == null ? '' : prompt), 'utf8');
  return p;
}

function parseHermesEvent(line) {
  const raw = String(line || '').trim();
  if (!raw) return { kind: 'ignore' };
  let evt;
  try { evt = JSON.parse(raw); } catch { return { kind: 'log', text: raw }; }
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
        kind: 'tool_result', name: String(evt.name || 'tool'),
        output: typeof evt.output === 'string' ? evt.output : JSON.stringify(evt.output ?? ''),
        isError: !!evt.is_error, durationMs: evt.duration_ms,
      };
    case 'result':
      return {
        kind: 'result',
        exitCode: typeof evt.exit_code === 'number' ? evt.exit_code : 0,
        text: String(evt.text || ''), tokens: evt.tokens || null,
        durationMs: evt.duration_ms, error: evt.error || null, replayGap: !!evt.replay_gap,
      };
    default:
      return { kind: 'ignore', type: evt.type };
  }
}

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

module.exports = {
  IS_WIN, resolveBin, explainSpawnError, isShim, winQuote, spawnTool,
  buildHermesArgv, writeQueryFile, parseHermesEvent, splitLines, buildCodexArgv,
};
