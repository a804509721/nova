'use strict';
// 适配器崩溃不能带走服务。
//
// 真实事故：沙箱/受限环境里点一下某个 agent，起进程**同步**抛 `EPERM`，
// 而当时那条执行路径没有 try —— 异常一路冒到 process 顶层，整个工作台进程退出。
// 一个执行器起不来是常态（没装、没权限、路径不对），它只能让**这一次 run** 失败。
//
// 这里钉两层：
//   1. 同步抛错的执行器 → startRun 不抛，且会话被标失败、锁被释放
//   2. nova-kernel 适配器的起进程处必须有 try（源码级守卫，防止将来又把它删掉）
//      （原来的守卫指向 codex 的 spawnTool 调用；codex 执行器已删除，靶点换成
//        唯一保留的本机执行器 nova-kernel）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-crash-'));
process.env.NOVA_DATA_DIR = tmpRoot;

const createAgentService = require('../apps/shell/src/agent-service');

function makeService() {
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
  return {
    svc: createAgentService({
      config: { dataDir: tmpRoot, defaultProject: tmpRoot, listenPort: 0 },
      store,
      models: { findModel: () => null },
      skills: { getApprovals: () => ({ mode: 'none' }) },
      utils,
      broadcast: () => {},
    }),
    statuses,
    appended,
  };
}

test('执行器同步抛错：服务不崩、会话标失败、锁被释放', () => {
  const { svc, statuses, appended } = makeService();
  svc.registerAgent('boom', () => { throw new Error('spawn EPERM'); });

  const ws = { sent: [] };
  const mc = { id: 'boom', type: 'boom', model: 'stub' };

  let r;
  assert.doesNotThrow(() => { r = svc.startRun(ws, mc, '来一发', 'conv-crash'); },
    '适配器同步抛错不该冒到调用方');
  assert.ok(r, 'startRun 必须返回一个对象（调度方要能拿到 cancel）');
  assert.strictEqual(typeof r.cancel, 'function');

  assert.ok(statuses.some(([id, s]) => id === 'conv-crash' && s === 'failed'),
    '崩掉的 run 必须把会话标成 failed，否则界面永远转圈');
  assert.strictEqual(svc.isRunning('conv-crash'), false,
    '锁必须释放，否则这个会话之后发什么都发不出去');
  assert.ok(appended.some(m => /失败|异常|启动/.test(String(m.content || ''))),
    '至少要落一条说明，而不是静默消失');
});

test('崩过一次之后，同一个会话还能继续发（锁没被卡死）', () => {
  const { svc } = makeService();
  svc.registerAgent('boom', () => { throw new Error('spawn EPERM'); });
  const ws = { sent: [] };
  const mc = { id: 'boom', type: 'boom', model: 'stub' };

  svc.startRun(ws, mc, '第一次', 'conv-retry');
  assert.strictEqual(svc.isRunning('conv-retry'), false);
  assert.doesNotThrow(() => svc.startRun(ws, mc, '第二次', 'conv-retry'));
});

test('源码守卫：nova-kernel 适配器起进程处必须有 try/catch', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'agents', 'nova-kernel.adapter.js'), 'utf8');
  const i = src.indexOf('spawn(bin, args');
  assert.ok(i > 0, 'nova-kernel 适配器的 spawn 调用不见了？');
  // 往前 400 字符内应能找到 try {
  const before = src.slice(Math.max(0, i - 400), i);
  assert.match(before, /try\s*\{/, 'nova-kernel 起进程外面必须有 try —— 否则 EPERM 会杀掉整个服务');
});

test('源码守卫：dispatchRun 调用点必须有 try/catch 兜底', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'agent-service.js'), 'utf8');
  const i = src.indexOf('proc = dispatchRun(');
  assert.ok(i > 0, 'dispatchRun 调用点变了？');
  const before = src.slice(Math.max(0, i - 300), i);
  assert.match(before, /try\s*\{/, 'dispatchRun 外面必须有 try —— 这是最后一道兜底');
});

test.after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });