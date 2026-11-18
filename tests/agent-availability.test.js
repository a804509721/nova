'use strict';
// 执行器可用性预检。
//
// 真实事故（用户截图）：会话停在某个本机没装的执行器上，用户一点发送 →
// 「✗ 启动失败：spawn EPERM」×2 + 「（没有文本输出）」+「✗ 本次任务失败（0s）」
// 叠一屏 —— 看不懂、没出路、还以为产品坏了。
//
// 修法钉三层，这里逐层回归：
//   1. checkExecutor：没装的执行器返回**人话原因**（纯 fs 探测，不起子进程）
//   2. availability / firstAvailableAgent：给 /api/models 和自动挑选执行器供数
//   3. startRun 预检：不可用的执行器根本不去 dispatch，一次失败收尾，原因随行
//
// codex / hermes / dsh 执行器已删除，本机只剩 nova-kernel；这几个历史 type 在
// dispatchRun / checkExecutor 里统一回落到 nova-kernel，下面有用例钉住这个回落。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-avail-'));
process.env.NOVA_DATA_DIR = tmpRoot;

const createAgentService = require('../apps/shell/src/agent-service');

const IS_WIN = process.platform === 'win32';

/** 造一个"真的存在"的假可执行文件，返回绝对路径 */
function fakeBin(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name + (IS_WIN ? '.exe' : ''));
  fs.writeFileSync(p, IS_WIN ? 'MZ' : '#!/bin/sh\n');
  return p;
}

function makeService({ config = {}, models = [], nodeOnline = false, ws = null } = {}) {
  const statuses = [];
  const appended = [];
  const store = {
    listProjects: () => ({ current: null, projects: [] }),
    listConversations: () => [],
    getConversation: () => ({ id: 'c1', messages: [] }),
    setConversationStatus: (id, s) => statuses.push([id, s]),
    appendMessage: (id, m) => appended.push(m),
    appendRunLog: () => {},
    upsertToolCall: () => {},
    emitEvent: () => {},
    addNotification: () => ({}),
    listMemory: () => [],
    setSessionId: () => {},
    getSessionId: () => null,
    setConversationMeta: () => {},
  };
  const utils = {
    shellQuote: (s) => JSON.stringify(s),
    safeSend: (ws, o) => ws.sent.push(o),
    findDanger: () => null,
  };
  const svc = createAgentService({
    config: Object.assign({ dataDir: tmpRoot, defaultProject: tmpRoot, listenPort: 0 }, config),
    store,
    models: {
      findModel: (id) => models.find((m) => m.id === id) || null,
      listConfig: () => models,
      listPublic: () => models,
    },
    skills: { getApprovals: () => ({ mode: 'none' }) },
    utils,
    nodeService: { isOnline: () => nodeOnline },
    // 带 convId 的消息在 agent-service 里走 broadcast（真实环境里就是广播给所有在线连接），
    // 测试要把它们收进同一个 ws.sent，否则只看得到不带 convId 的 notify。
    broadcast: (m) => { if (ws) ws.sent.push(m); },
  });
  return { svc, statuses, appended };
}

/* 环境隔离：别让宿主机真装了什么把探测结果带偏 */
const SAVED_ENV = { NOVA_ACP_BIN: process.env.NOVA_ACP_BIN };
test.beforeEach(() => { delete process.env.NOVA_ACP_BIN; });
test.after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

/* ---------------- 1. checkExecutor ---------------- */

test('nova-kernel：NOVA_ACP_BIN 缺失 → 提示跑 kernel:install；存在 → 可用', () => {
  const { svc } = makeService();
  // 名字必须"全世界都没有"：probeBin 会像 resolveBin 一样回退到 PATH 找同名文件，
  // 而 CI 会把 kernel/.venv/Scripts 放进 PATH（nova-acp.exe 就在那儿），
  // 用一个真实名字会让这条断言随环境飘。
  process.env.NOVA_ACP_BIN = path.join(tmpRoot, 'missing', 'nova-acp-not-installed-xyz');
  const why = svc.checkExecutor({ id: 'nova-kernel', type: 'nova-kernel' });
  assert.ok(why && /nova-acp|kernel:install/.test(why), '应指向安装命令，实际: ' + why);
  const bin = fakeBin(path.join(tmpRoot, 'bin2'), 'nova-acp');
  process.env.NOVA_ACP_BIN = bin;
  assert.strictEqual(svc.checkExecutor({ id: 'nova-kernel', type: 'nova-kernel' }), null);
  // 旧类型名 devagent 同样按 nova-kernel 判
  assert.strictEqual(svc.checkExecutor({ id: 'x', type: 'devagent' }), null);
});

test('历史类型 codex / hermes / dsh：按 nova-kernel 探测（执行器已删除，不再单独判死）', () => {
  const { svc } = makeService();
  process.env.NOVA_ACP_BIN = path.join(tmpRoot, 'missing', 'nova-acp-not-installed-xyz');
  for (const type of ['codex', 'hermes', 'dsh']) {
    const why = svc.checkExecutor({ id: type, type });
    assert.ok(why && /nova-acp|kernel:install/.test(why),
      type + ' 应回落成 nova-kernel 的探测结果，实际: ' + why);
  }
  process.env.NOVA_ACP_BIN = fakeBin(path.join(tmpRoot, 'bin-legacy'), 'nova-acp');
  for (const type of ['codex', 'hermes', 'dsh']) {
    assert.strictEqual(svc.checkExecutor({ id: type, type }), null, type + ' 应判为可用');
  }
});

test('node：节点离线 → 不可用；在线 → 可用', () => {
  const off = makeService({ nodeOnline: false }).svc;
  assert.match(off.checkExecutor({ id: 'n1', type: 'node', nodeId: 'n1' }) || '', /离线/);
  const on = makeService({ nodeOnline: true }).svc;
  assert.strictEqual(on.checkExecutor({ id: 'n1', type: 'node', nodeId: 'n1' }), null);
});

test('纯对话模型（openai 等）不探测本机二进制 → 一律可用', () => {
  const { svc } = makeService();
  assert.strictEqual(svc.checkExecutor({ id: 'deepseek', type: 'openai' }), null);
  assert.strictEqual(svc.checkExecutor({ id: 'whatever', type: '' }), null);
});

/* ---------------- 2. availability / firstAvailableAgent ---------------- */

test('availability：agent 逐个探测，对话模型恒可用', () => {
  process.env.NOVA_ACP_BIN = fakeBin(path.join(tmpRoot, 'bin3'), 'nova-acp');
  const models = [
    { id: 'nova-kernel', type: 'nova-kernel', canAgent: true },
    { id: 'n1', type: 'node', nodeId: 'n1', canAgent: true },
    { id: 'deepseek', type: 'openai', canAgent: false, canChat: true },
  ];
  const { svc } = makeService({ models, nodeOnline: false });
  const av = svc.availability();
  assert.strictEqual(av['nova-kernel'].available, true);
  assert.strictEqual(av['n1'].available, false);
  assert.ok(av['n1'].reason, '不可用必须带原因（前端 title 提示用）');
  assert.strictEqual(av['deepseek'].available, true);
});

test('firstAvailableAgent：跳过不可用的，nova-kernel 优先', () => {
  process.env.NOVA_ACP_BIN = fakeBin(path.join(tmpRoot, 'bin4'), 'nova-acp');
  const models = [
    { id: 'n1', type: 'node', nodeId: 'n1', canAgent: true },
    { id: 'nova-kernel', type: 'nova-kernel', canAgent: true },
    { id: 'deepseek', type: 'openai', canAgent: false },
  ];
  const { svc } = makeService({ models, nodeOnline: false });
  const pick = svc.firstAvailableAgent();
  assert.ok(pick, '必须能挑出一个可用 agent');
  assert.strictEqual(pick.id, 'nova-kernel');
});

test('firstAvailableAgent：全不可用 → null（调用方自己兜底，不硬派）', () => {
  const models = [{ id: 'n1', type: 'node', nodeId: 'n1', canAgent: true }];
  const { svc } = makeService({ models, nodeOnline: false });
  assert.strictEqual(svc.firstAvailableAgent(), null);
});

/* ---------------- 3. startRun 预检 ---------------- */

test('startRun：不可用的执行器不去 dispatch，一次收尾且原因随行', () => {
  const ws = { sent: [] };
  process.env.NOVA_ACP_BIN = path.join(tmpRoot, 'missing', 'nova-acp-not-installed-xyz');
  const { svc, statuses, appended } = makeService({ ws });
  let dispatched = false;
  svc.registerAgent('nova-kernel', () => { dispatched = true; throw new Error('不该走到这'); });

  const r = svc.startRun(ws, { id: 'nova-kernel', type: 'nova-kernel', canAgent: true, name: 'Nova 内核' }, '写个函数', 'conv-avail');

  assert.strictEqual(dispatched, false, '预检拦下后绝不能再起进程');
  assert.ok(r && typeof r.cancel === 'function');
  assert.ok(statuses.some(([id, s]) => id === 'conv-avail' && s === 'failed'), '会话必须落 failed，不能永远转圈');
  assert.strictEqual(svc.isRunning('conv-avail'), false, '锁必须释放');

  const toolMsg = ws.sent.find((m) => m.type === 'tool');
  assert.ok(toolMsg && /不可用/.test(toolMsg.text) && /nova-acp|kernel:install/.test(toolMsg.text),
    '要有一条说人话的 tool 消息，实际: ' + JSON.stringify(ws.sent.map((m) => m.type)));
  const done = ws.sent.find((m) => m.type === 'done');
  assert.ok(done && Number(done.rc) > 0, '必须走 done 收尾（前端才会出失败条）');
  assert.ok(done.reason && /nova-acp|kernel:install/.test(done.reason), 'done 要带失败原因，实际: ' + done.reason);
  // 历史里落的是原因本身，不是「（进程异常退出，没有文本输出）」
  const asst = appended.filter((m) => m.role === 'assistant' && m.mode === 'agent');
  assert.ok(asst.length >= 1);
  assert.ok(!/进程异常退出/.test(asst.map((m) => m.content).join('')),
    '失败原因已知时不许再落无信息量占位符');
});

test('startRun：可用的执行器照常 dispatch（预检不误伤）', () => {
  process.env.NOVA_ACP_BIN = fakeBin(path.join(tmpRoot, 'bin5'), 'nova-acp');
  const { svc } = makeService();
  let dispatched = false;
  svc.registerAgent('nova-kernel', (mc, p, d, t, tc, done) => { dispatched = true; setTimeout(() => done(0, '0.1'), 0); return { cancel() {} }; });
  const ws = { sent: [] };
  svc.startRun(ws, { id: 'nova-kernel', type: 'nova-kernel', canAgent: true }, 'hi', 'conv-ok');
  assert.strictEqual(dispatched, true, '装了的可执行文件必须放行');
});

test('startRun：历史 type 的模型被静默迁到 nova-kernel（不再有任何 codex 通道）', () => {
  process.env.NOVA_ACP_BIN = fakeBin(path.join(tmpRoot, 'bin6'), 'nova-acp');
  const { svc } = makeService();
  let dispatched = false;
  svc.registerAgent('nova-kernel', (mc, p, d, t, tc, done) => { dispatched = true; setTimeout(() => done(0, '0.1'), 0); return { cancel() {} }; });
  const ws = { sent: [] };
  svc.startRun(ws, { id: 'legacy-codex', name: 'Codex', type: 'codex', canAgent: true }, 'hi', 'conv-legacy');
  assert.strictEqual(dispatched, true, '历史 type 必须回落到 nova-kernel 并真的跑起来');
});
