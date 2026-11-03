#!/usr/bin/env node
// ============================================================
// 知行 — 远程 Agent 节点
// 部署在任意一台机器上，通过 WebSocket 连回知行控制中心，
// 在本机执行 hermes / codex，并把每条流式输出实时回报。
//
// 用法：
//   cp .env.example .env
//   npm install            # 只需 ws 依赖（或 Node 22+ 用内置 WebSocket）
//   node server.js
//
// 环境变量：
//   ZHIXING_URL      控制中心地址，默认 ws://127.0.0.1:53888/node-ws
//   ZHIXING_TOKEN    知行令牌（必须与控制中心一致）
//   NODE_ID          本节点唯一 id，默认 node-1
//   NODE_NAME        显示名，默认 远程节点1
//   HERMES_BIN       hermes 二进制路径
//   CODEX_BIN        codex 二进制路径
//   WORKDIR          本节点工作目录
// ============================================================
// Node 22+ 内置全局 WebSocket；旧版用 ws 库
const WebSocketClass = (typeof WebSocket !== 'undefined') ? WebSocket : require('ws');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ZHIXING_URL = process.env.ZHIXING_URL || 'ws://127.0.0.1:53888/node-ws';
const ZHIXING_TOKEN = process.env.ZHIXING_TOKEN || '';
const NODE_ID = process.env.NODE_ID || 'node-1';
const NODE_NAME = process.env.NODE_NAME || '远程节点1';
const HERMES_BIN = process.env.HERMES_BIN || (fs.existsSync('/home/ubuntu/hermes-agent/venv/bin/hermes') ? '/home/ubuntu/hermes-agent/venv/bin/hermes' : 'hermes');
const CODEX_BIN = process.env.CODEX_BIN || 'codex';
const OPENCLAW_BIN = process.env.OPENCLAW_BIN || 'openclaw';
const WORKDIR = process.env.WORKDIR || process.cwd();

// 本节点声明的可执行 agent 列表（会注册给知行，显示在模型选择器）
// 注册时会自动过滤：只注册本机实际装了的二进制（见 availAgents）
const NODE_AGENTS = [
  { id: 'hermes', name: 'Hermes', type: 'hermes', bin: HERMES_BIN },
  { id: 'codex', name: 'Codex Agent', type: 'codex', bin: CODEX_BIN },
  { id: 'openclaw', name: 'OpenClaw', type: 'openclaw', bin: OPENCLAW_BIN },
];

// 检测某二进制是否可用：绝对路径看存在性，裸命令名看 PATH
function isAvailable(bin) {
  if (!bin) return false;
  if (bin.includes('/')) return fs.existsSync(bin);
  try { execSync('command -v ' + shellQuote(bin), { stdio: 'ignore' }); return true; }
  catch { return false; }
}
function availAgents() { return NODE_AGENTS.filter(a => isAvailable(a.bin)); }

let ws = null;
let reconnectDelay = 1000;
const runningTasks = new Map(); // taskId -> { proc }

function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

function ensureWorkspace() {
  if (!fs.existsSync(WORKDIR)) fs.mkdirSync(WORKDIR, { recursive: true });
}

// ===== 本机执行 agent（与知行 runHermes/runCodex 同构）=====
function runHermes(prompt, onDelta, onTool, onDone) {
  ensureWorkspace();
  const started = Date.now();
  const proc = spawn('/bin/sh', ['-c',
    `exec ${HERMES_BIN} -z ${shellQuote(prompt)} --stream`
  ], { cwd: WORKDIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', chunk => { const s = chunk.toString('utf8'); if (s.trim()) onDelta(s); });
  proc.stderr.on('data', chunk => { const s = chunk.toString('utf8').trim(); if (s) onTool(s); });
  proc.on('close', code => onDone(code, ((Date.now() - started) / 1000).toFixed(1)));
  proc.on('error', err => { onTool('✗ 启动失败: ' + err.message); onDone(-1, '0'); });
  return proc;
}

function runCodex(prompt, onDelta, onTool, onDone) {
  ensureWorkspace();
  const started = Date.now();
  const proc = spawn('/bin/sh', ['-c',
    `exec ${CODEX_BIN} exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox ${shellQuote(prompt)} < /dev/null`
  ], { cwd: WORKDIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = ''; let doneSent = false;
  const finish = (code, elapsed) => { if (doneSent) return; doneSent = true; try { onDone(code, elapsed); } catch {} };
  proc.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    while (true) {
      const idx = buf.indexOf('\n');
      if (idx < 0) break;
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let evt; try { evt = JSON.parse(line); } catch { onDelta(line + '\n'); continue; }
      const t = evt.type || '';
      if (t === 'item.completed') {
        const item = evt.item || {};
        if (item.type === 'agent_message' && item.text) onDelta(item.text);
        else if (item.type === 'error') { const m = item.message || ''; if (!m.includes('Model metadata')) onTool('✗ ' + m); }
        else if (item.type === 'command_execution' || item.type === 'tool_call' || item.type === 'function_call') { const cmd = item.command || item.name || ''; if (cmd) onTool('⚙ ' + cmd); }
      } else if (t === 'turn.completed') { finish(0, ((Date.now() - started) / 1000).toFixed(1)); }
      else if (t === 'turn.failed' || t === 'error') { const em = (evt.error && evt.error.message) || evt.message || ''; if (em && !em.includes('Model metadata')) onTool('✗ ' + em); }
    }
  });
  proc.stderr.on('data', chunk => {
    const s = chunk.toString('utf8').trim();
    const noise = ['Reading additional input', 'Model metadata', 'request_user_input', 'OutputTextDelta without active item'];
    if (s && !noise.some(n => s.includes(n))) onTool(s);
  });
  proc.on('close', code => finish(code, ((Date.now() - started) / 1000).toFixed(1)));
  proc.on('error', err => { onTool('✗ 启动失败: ' + err.message); finish(-1, '0'); });
  return proc;
}

// ===== OpenClaw agent 执行（headless 一次性，非流式）=====
// 注意：openclaw agent exec 是执行完一次性输出，不像 hermes 能逐 token 流式。
// 所以这里收集完整 stdout 后一次性 onDelta。--json 输出稳定 envelope 结构。
function runOpenclaw(prompt, onDelta, onTool, onDone) {
  ensureWorkspace();
  const started = Date.now();
  const proc = spawn('/bin/sh', ['-c',
    `exec ${OPENCLAW_BIN} agent exec --json --cwd ${shellQuote(WORKDIR)} ${shellQuote(prompt)}`
  ], { cwd: WORKDIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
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
    onDone(code, ((Date.now() - started) / 1000).toFixed(1));
  });
  proc.on('error', err => { onTool('✗ 启动失败: ' + err.message); onDone(-1, '0'); });
  return proc;
}

function send(obj) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} } }

// ===== 处理知行派发的任务 =====
function handleRun(msg) {
  const { taskId, prompt, model } = msg;
  const agent = NODE_AGENTS.find(a => a.id === model) || NODE_AGENTS[0];
  const onDelta = t => send({ type: 'delta', taskId, text: t });
  const onTool = t => send({ type: 'tool', taskId, text: t });
  const onDone = (rc, elapsed) => { runningTasks.delete(taskId); console.error(`[node] 任务 ${taskId} 完成 rc=${rc} elapsed=${elapsed}`); send({ type: 'done', taskId, rc, elapsed }); };
  let proc;
  if (agent.type === 'hermes') proc = runHermes(prompt, onDelta, onTool, onDone);
  else if (agent.type === 'openclaw') proc = runOpenclaw(prompt, onDelta, onTool, onDone);
  else proc = runCodex(prompt, onDelta, onTool, onDone);
  runningTasks.set(taskId, proc);
}

// ===== 连接知行控制中心 =====
function connect() {
  const url = new URL(ZHIXING_URL);
  url.searchParams.set('token', ZHIXING_TOKEN);
  ws = new WebSocketClass(url.toString());
  ws.onopen = () => {
    reconnectDelay = 1000;
    console.log(`[node] 已连接知行: ${ZHIXING_URL}, 注册 ${NODE_ID} (${NODE_NAME})`);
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
  ws.onclose = () => { console.log('[node] 与知行断开，重连中…'); setReconnect(); };
  ws.onerror = e => { console.log('[node] 连接错误: ' + (e && e.message || e)); setReconnect(); };
}

let reconnectTimer = null;
function setReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
}

connect();
console.log(`[node] 节点 ${NODE_ID} (${NODE_NAME}) 启动，工作目录: ${WORKDIR}`);
console.log(`[node] hermes=${HERMES_BIN} codex=${CODEX_BIN}`);