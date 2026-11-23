#!/usr/bin/env node
// ============================================================
// Nova — 远程 Agent 节点
// 部署在任意一台机器上，通过 WebSocket 连回 Nova 控制中心，
// 在本机执行 hermes / codex / openclaw，并把每条流式输出实时回报。
//
// 用法：
//   cp .env.example .env
//   npm install            # 只需 ws 依赖（或 Node 22+ 用内置 WebSocket）
//   node server.js
//
// 环境变量：
//   NOVA_CENTER_URL      控制中心地址，默认 ws://127.0.0.1:53888/node-ws
//   NOVA_NODE_TOKEN      节点令牌（与控制中心 NOVA_NODE_TOKEN 一致；兼容 NOVA_TOKEN）
//   NODE_ID          本节点唯一 id，默认 node-1
//   NODE_NAME        显示名，默认 远程节点1
//   HERMES_BIN       hermes 二进制路径
//   CODEX_BIN        codex 二进制路径
//   WORKDIR          本节点工作目录
// ============================================================
// Node 22+ 内置全局 WebSocket；旧版用 ws 库
const WebSocketClass = (typeof WebSocket !== 'undefined') ? WebSocket : require('ws');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// 加载同目录 .env（零依赖）：README 教 cp .env.example .env 后直接 node server.js，
// 但 Node 不会自动读 .env —— 之前配置写了却不生效，节点一直用默认值连错端口。
// 只填没设置过的变量（显式环境变量优先），跳过注释/空行，剥引号。
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const raw of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
  }
} catch (e) {
  console.warn('[node] .env 读取失败（继续用环境变量）:', e.message);
}
const {
  resolveBin, spawnTool, buildHermesArgv, writeQueryFile,
  parseHermesEvent, splitLines, buildCodexArgv, explainSpawnError,
} = require('./lib/streams');
const { buildChildEnv } = require('./lib/child-env');

// agent 子进程只拿白名单环境变量。process.env 里有 NOVA_TOKEN / NOVA_NODE_TOKEN，
// 全量继承 = 模型一条 `echo $TOKEN` 就能提权。见 lib/child-env.js。
const agentEnv = () => buildChildEnv(process.env, process.env.NODE_ALLOWED_ENV);

const NOVA_CENTER_URL = process.env.NOVA_CENTER_URL || ('ws://127.0.0.1:' + (process.env.NOVA_PORT || '53888') + '/node-ws');
// 节点令牌：控制中心自 v-后改为独立 NOVA_NODE_TOKEN（不再借用主令牌）。
// 优先读新变量；回落到 NOVA_TOKEN 只为兼容老 .env——服务端校验的始终是
// 它自己的 NOVA_NODE_TOKEN，所以两边必须填同一个值。
const NOVA_TOKEN = process.env.NOVA_NODE_TOKEN || process.env.NOVA_TOKEN || '';
const NODE_ID = process.env.NODE_ID || 'node-1';
const NODE_NAME = process.env.NODE_NAME || '远程节点1';
const HERMES_BIN = process.env.HERMES_BIN || 'hermes';
const CODEX_BIN = process.env.CODEX_BIN || 'codex';
const OPENCLAW_BIN = process.env.OPENCLAW_BIN || 'openclaw';
const WORKDIR = process.env.WORKDIR || process.cwd();

// 本节点声明的可执行 agent 列表（会注册给 Nova，显示在模型选择器）
// 注册时会自动过滤：只注册本机实际装了的二进制（见 availAgents）
const NODE_AGENTS = [
  { id: 'hermes', name: 'Hermes', type: 'hermes', bin: HERMES_BIN },
  { id: 'codex', name: 'Codex Agent', type: 'codex', bin: CODEX_BIN },
  { id: 'openclaw', name: 'OpenClaw', type: 'openclaw', bin: OPENCLAW_BIN },
];

// 检测某二进制是否可用：绝对路径看存在性，裸命令名看 PATH
function isAvailable(bin) {
  if (!bin) return false;
  if (bin.includes('/') || bin.includes('\\')) return fs.existsSync(bin);
  try {
    execSync((process.platform === 'win32' ? 'where ' : 'command -v ') + shellQuote(bin), { stdio: 'ignore' });
    return true;
  } catch { return false; }
}
function availAgents() { return NODE_AGENTS.filter(a => isAvailable(a.bin)); }

let ws = null;
let reconnectDelay = 1000;
const runningTasks = new Map(); // taskId -> proc

function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

function ensureWorkspace() {
  try { if (!fs.existsSync(WORKDIR)) fs.mkdirSync(WORKDIR, { recursive: true }); } catch {}
}

// ===== Hermes（chat --query-file --format stream-json）=====
// 旧的 `/bin/sh -c "hermes -z ... --stream"` 在 Windows 上必然 ENOENT，
// 且 `-z` 没有 --stream 选项、只输出最终文本（拿不到工具事件）。
function runHermes(prompt, model, onDelta, onTool, onToolCall, onDone) {
  ensureWorkspace();
  const started = Date.now();
  let doneSent = false, buf = '', toolSeq = 0, queryFile = '';
  const pending = new Map();

  const finish = code => {
    if (doneSent) return;
    doneSent = true;
    try { onDone(code, ((Date.now() - started) / 1000).toFixed(1)); } catch {}
    if (queryFile) { try { fs.unlinkSync(queryFile); } catch {} queryFile = ''; }
  };

  let proc;
  try {
    queryFile = writeQueryFile(prompt, 'node');
    const { exe, args } = buildHermesArgv({
      bin: resolveBin(HERMES_BIN),
      queryFile,
      // 不把控制中心的 agent id（hermes/codex/openclaw）当模型名传给 --model：
      // 那不是网关认识的模型 id（会报"模型不可用：hermes"）。跑什么模型由节点
      // 本机 hermes 配置决定；要覆盖用 HERMES_MODEL 显式配真实模型 id。
      model: process.env.HERMES_MODEL || undefined,
      // gateway 的 session_create 契约只认 cli/tui/gui/acp/tool/oneshot；
      // 'nova-node' 会被拒（Gateway does not support source）。用 tool 语义最贴切。
      source: process.env.HERMES_SOURCE || 'tool',
    });
    proc = spawnTool(exe, args, { cwd: WORKDIR, env: agentEnv() });
  } catch (e) {
    onTool('✗ ' + explainSpawnError('hermes', e));
    finish(-1);
    return { kill() {} };
  }

  proc.stdout.on('data', chunk => {
    const [lines, rest] = splitLines(buf + chunk.toString('utf8'));
    buf = rest;
    for (const line of lines) {
      const ev = parseHermesEvent(line);
      if (ev.kind === 'delta') {
        if (ev.text) onDelta(ev.text);
      } else if (ev.kind === 'tool_start') {
        const id = 'n' + (++toolSeq) + '_' + Date.now().toString(36);
        pending.set(ev.name, id);
        onToolCall({
          type: 'tool_call', id, tool: ev.name,
          args: ev.input ? JSON.stringify(ev.input).slice(0, 500) : '',
          output: '', status: 'running',
        });
      } else if (ev.kind === 'tool_result') {
        const id = pending.get(ev.name) || ('n' + (++toolSeq) + '_' + Date.now().toString(36));
        pending.delete(ev.name);
        onToolCall({
          type: 'tool_call', id, tool: ev.name,
          output: String(ev.output || '').slice(0, 5000),
          status: ev.isError ? 'error' : 'done',
        });
      } else if (ev.kind === 'result') {
        if (ev.text) onDelta(ev.text);
        if (ev.error) onTool('✗ ' + ((ev.error && ev.error.message) || ev.error));
        finish(typeof ev.exitCode === 'number' ? ev.exitCode : 0);
      }
    }
  });
  proc.stderr.on('data', chunk => {
    const s = chunk.toString('utf8').trim();
    if (s) onTool(s.slice(0, 400));
  });
  proc.on('close', code => finish(code == null ? 0 : code));
  proc.on('error', err => { onTool('✗ ' + explainSpawnError('hermes', err)); finish(-1); });
  return proc;
}

// ===== Codex（argv 直起 + JSON 事件流）=====
function runCodex(prompt, model, onDelta, onTool, onToolCall, onDone) {
  ensureWorkspace();
  const started = Date.now();
  let buf = '', doneSent = false, toolSeq = 0;
  const pending = new Map();
  const finish = code => {
    if (doneSent) return;
    doneSent = true;
    try { onDone(code, ((Date.now() - started) / 1000).toFixed(1)); } catch {}
  };

  let proc;
  try {
    const { exe, args } = buildCodexArgv({
      bin: resolveBin(CODEX_BIN),
      sandbox: process.env.NOVA_CODEX_SANDBOX || 'workspace-write',
      network: process.env.NOVA_CODEX_NET !== '0',
      prompt,
    });
    proc = spawnTool(exe, args, { cwd: WORKDIR, env: agentEnv() });
  } catch (e) {
    onTool('✗ ' + explainSpawnError('codex', e));
    finish(-1);
    return { kill() {} };
  }

  const cardOf = item => ({
    tool: item.command || item.name || item.tool || 'tool',
    args: item.arguments ? JSON.stringify(item.arguments).slice(0, 500)
      : (item.command ? String(item.command).slice(0, 500) : ''),
  });

  proc.stdout.on('data', chunk => {
    const [lines, rest] = splitLines(buf + chunk.toString('utf8'));
    buf = rest;
    for (const line of lines) {
      if (!line.trim()) continue;
      let evt;
      try { evt = JSON.parse(line); } catch { onDelta(line + '\n'); continue; }
      const t = evt.type || '';
      if (t === 'item.started') {
        const item = evt.item || {};
        if (item.type === 'command_execution' || item.type === 'tool_call' || item.type === 'function_call') {
          const { tool, args } = cardOf(item);
          const id = item.id || item.call_id || ('c' + (++toolSeq) + '_' + Date.now().toString(36));
          pending.set(item.id || item.call_id || tool, id);
          onToolCall({ type: 'tool_call', id, tool, args, output: '', status: 'running' });
        }
      } else if (t === 'item.completed') {
        const item = evt.item || {};
        if (item.type === 'agent_message' && item.text) onDelta(item.text);
        else if (item.type === 'error') {
          const m = item.message || '';
          if (!m.includes('Model metadata')) onTool('✗ ' + m);
        } else if (item.type === 'command_execution' || item.type === 'tool_call' || item.type === 'function_call') {
          const { tool, args } = cardOf(item);
          const id = pending.get(item.id || item.call_id || tool)
            || item.id || item.call_id || ('c' + (++toolSeq) + '_' + Date.now().toString(36));
          const output = item.output || item.aggregated_output || item.result || '';
          onToolCall({ type: 'tool_call', id, tool, args, output: String(output).slice(0, 5000), status: 'done' });
        }
      } else if (t === 'turn.completed') {
        finish(0);
      } else if (t === 'turn.failed' || t === 'error') {
        const em = (evt.error && evt.error.message) || evt.message || '';
        if (em && !em.includes('Model metadata')) onTool('✗ ' + em);
        finish(-1);
      }
    }
  });
  proc.stderr.on('data', chunk => {
    const s = chunk.toString('utf8').trim();
    const noise = ['Reading additional input', 'Model metadata', 'request_user_input',
      'OutputTextDelta without active item', 'ReasoningSummaryDelta without active item'];
    if (s && !noise.some(n => s.includes(n))) onTool(s);
  });
  proc.on('close', code => finish(code == null ? 0 : code));
  proc.on('error', err => { onTool('✗ ' + explainSpawnError('codex', err)); finish(-1); });
  return proc;
}

// ===== OpenClaw（headless 一次性，非流式）=====
// openclaw agent exec 是执行完一次性输出，不像 hermes 能逐 token 流式。
function runOpenclaw(prompt, model, onDelta, onTool, onToolCall, onDone) {
  ensureWorkspace();
  const started = Date.now();
  let buf = '', doneSent = false;
  const finish = code => {
    if (doneSent) return;
    doneSent = true;
    try { onDone(code, ((Date.now() - started) / 1000).toFixed(1)); } catch {}
  };
  const args = ['agent', 'exec', '--json', '--cwd', WORKDIR, String(prompt || '')];
  let proc;
  try {
    proc = spawnTool(resolveBin(OPENCLAW_BIN), args, { cwd: WORKDIR, env: agentEnv() });
  } catch (e) {
    onTool('✗ ' + explainSpawnError('openclaw', e));
    finish(-1);
    return { kill() {} };
  }
  proc.stdout.on('data', chunk => { buf += chunk.toString('utf8'); });
  proc.stderr.on('data', chunk => {
    const s = chunk.toString('utf8').trim();
    if (s) onTool(s);
  });
  proc.on('close', code => {
    let final = '';
    try {
      const j = JSON.parse(buf);
      final = j.final || (j.payloads || []).map(p => p.text || p.content || '').join('');
    } catch { final = buf; }
    if (final) onDelta(final + '\n');
    finish(code == null ? 0 : code);
  });
  proc.on('error', err => { onTool('✗ ' + explainSpawnError('openclaw', err)); finish(-1); });
  return proc;
}

function send(obj) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} } }

// ===== 处理 Nova 派发的任务 =====
function handleRun(msg) {
  const { taskId, prompt, model } = msg;
  // 优先用控制中心指定的 agent；找不到时兜底到本机实际可用的第一个，
  // 不能盲兜 NODE_AGENTS[0]（hermes）——本机没装 hermes 就会甩 ENOENT 天书。
  const agent = NODE_AGENTS.find(a => a.id === model && isAvailable(a.bin))
    || availAgents()[0]
    || NODE_AGENTS.find(a => a.id === model)
    || NODE_AGENTS[0];
  const onDelta = t => send({ type: 'delta', taskId, text: t });
  const onTool = t => send({ type: 'tool', taskId, text: t });
  // 结构化工具卡：控制中心据此渲染「执行中/完成/失败」卡片，而不是一行日志
  const onToolCall = payload => send({ type: 'tool_call', taskId, payload });
  const onDone = (rc, elapsed) => {
    runningTasks.delete(taskId);
    console.error(`[node] 任务 ${taskId} 完成 rc=${rc} elapsed=${elapsed}`);
    send({ type: 'done', taskId, rc, elapsed });
  };
  let proc;
  if (agent.type === 'hermes') proc = runHermes(prompt, model, onDelta, onTool, onToolCall, onDone);
  else if (agent.type === 'openclaw') proc = runOpenclaw(prompt, model, onDelta, onTool, onToolCall, onDone);
  else proc = runCodex(prompt, model, onDelta, onTool, onToolCall, onDone);
  runningTasks.set(taskId, proc);
}

// ===== 连接 Nova 控制中心 =====
function connect() {
  const url = new URL(NOVA_CENTER_URL);
  url.searchParams.set('token', NOVA_TOKEN);
  ws = new WebSocketClass(url.toString());
  ws.onopen = () => {
    reconnectDelay = 1000;
    console.log(`[node] 已连接 Nova: ${NOVA_CENTER_URL}, 注册 ${NODE_ID} (${NODE_NAME})`);
    const regs = availAgents();
    console.log(`[node] 可用 agent: ${regs.map(a => a.id).join(', ') || '(无)'}`);
    send({ type: 'register', node: { id: NODE_ID, name: NODE_NAME, kind: 'agent', models: regs } });
  };
  ws.onmessage = e => {
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'run') handleRun(msg);
    else if (msg.type === 'cancel') { const p = runningTasks.get(msg.taskId); if (p) { try { p.kill('SIGTERM'); } catch {} } }
    else if (msg.type === 'ping') send({ type: 'pong' });
    else if (msg.type === 'registered') console.log('[node] 注册成功: ' + msg.nodeId);
  };
  ws.onclose = () => { console.log('[node] 与 Nova 断开，重连中…'); setReconnect(); };
  ws.onerror = e => { console.log('[node] 连接错误: ' + ((e && e.message) || e)); setReconnect(); };
}

let reconnectTimer = null;
function setReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
}

connect();
console.log(`[node] 节点 ${NODE_ID} (${NODE_NAME}) 启动，工作目录: ${WORKDIR}`);
console.log(`[node] hermes=${HERMES_BIN} codex=${CODEX_BIN} openclaw=${OPENCLAW_BIN}`);
