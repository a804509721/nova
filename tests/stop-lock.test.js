// 停止必须真的把会话解锁。
//
// 曾经的真实故障：用户点 ⏹ 停止，界面提示"已停止"，但再发消息永远被
// 「上一条任务还没跑完」挡住 —— 因为内核适配器的 cancel 里先把 finished 置了 true，
// 而 finish() 第一行就是 if (finished) return，onDone 永不回调，
// 外壳的会话锁（runningConvs）只在 doneCb 里释放 → 这个会话直接废掉。
//
// 这里两层都钉住：
//   1) 适配器：cancel 必须回调 onDone（且只回调一次），并把在跑的工具卡片收口
//   2) 外壳：执行器万一还是没回 done，stopTask 的兜底也必须把锁放开
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-stop-'));
process.env.NOVA_DATA_DIR = tmpRoot;
delete process.env.NOVA_ACP_BIN;

const createNovaKernelAdapter = require('../apps/shell/src/agents/nova-kernel.adapter');
const createAgentService = require('../apps/shell/src/agent-service');
const { pipeBlockedReason } = require('./_spawn-guard');

function waitFor(fn, ms = 3000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      let v = false;
      try { v = fn(); } catch {}
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error('waitFor 超时'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

// 这条要 spawn stub-acp 子进程；管道被禁的环境里显式跳过（第二条用例不 spawn，照跑）
test('内核适配器：cancel 必须回调 onDone，并收口在跑的工具',
  { skip: pipeBlockedReason() }, async () => {
  const evts = [];
  const adapter = createNovaKernelAdapter({
    config: {
      dataDir: tmpRoot,
      listenPort: 0,
      // node stub-acp.js 当作执行器入口（真实环境是 nova-acp.exe）
      novaKernelBin: process.execPath,
      novaAcpArgs: [path.join(__dirname, 'fixtures', 'stub-acp.js')],
      dangerousKeywords: [],
    },
    utils: {},
    getApprovals: () => ({ mode: 'none' }),
    storeV2: null,
    emitEvent: (type, convId, data) => evts.push({ type, convId, data }),
  });

  const toolCalls = [];
  const tools = [];
  let doneCount = 0;
  let doneArgs = null;
  const doneP = new Promise((resolve) => {
    const handle = adapter.run(
      { model: 'stub-model', baseUrl: 'http://127.0.0.1:1/v1', contextWindow: 8192 },
      'hi',
      () => {},
      (t) => tools.push(t),
      (tc) => toolCalls.push(tc),
      (code, elapsed, extra) => { doneCount++; doneArgs = { code, extra }; resolve(); },
      'conv-stop-1',
      () => Promise.resolve(false),
      tmpRoot,
      null,
      null,
    );
    // 等它跑起来（工具已开始）再停止
    waitFor(() => toolCalls.some((c) => c.status === 'running'))
      .then(() => handle.cancel('⏹ 已停止'))
      .catch((e) => { throw e; });
  });

  await doneP;
  // 给可能的二次回调一点时间，确认没有重复收尾
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(doneCount, 1, 'cancel 必须且只能回调一次 onDone');
  assert.equal(doneArgs.code, -1);
  assert.equal(doneArgs.extra && doneArgs.extra.stopped, true, '要标记成"用户停止"，不能报成进程异常退出');
  const lastTool = toolCalls[toolCalls.length - 1];
  assert.equal(lastTool.id, 'stub-tool-1');
  assert.equal(lastTool.status, 'error', '被中断的工具卡片必须收口，否则前端永远"执行中…"');
  assert.ok(tools.some((t) => String(t).includes('已停止')), '运行日志里要有"已停止"');
  const closeEvt = evts.find((e) => e.type === 'tool_result' && e.data && e.data.tcId === 'stub-tool-1');
  assert.ok(closeEvt, '事件流要补一条 tool_result，否则右侧「最近活动」永远挂着 running');
  assert.equal(closeEvt.data.status, 'cancelled');

  adapter.shutdown();
});

test('外壳兜底：执行器不回 done 时，停止也要把会话锁放开', async () => {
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
  };
  const utils = { shellQuote: (s) => JSON.stringify(s), safeSend: (ws, o) => ws.sent.push(o), findDanger: () => null };
  const wsRef = { ws: null };
  const svc = createAgentService({
    config: { dataDir: tmpRoot, defaultProject: tmpRoot, listenPort: 0 },
    store,
    models: { findModel: () => null },
    skills: { getApprovals: () => ({ mode: 'none' }) },
    utils,
    // 带 convId 的消息走 broadcast，测试里落到同一个 ws.sent 才能断言
    broadcast: (m) => { if (wsRef.ws) wsRef.ws.sent.push(m); },
  });

  // 一个"cancel 什么也不做"的执行器：最坏情况，永远不回 done
  svc.registerAgent('never-done', () => ({ cancel() {} }));

  const mc = { id: 'hang', type: 'never-done', model: 'stub' };
  const ws = { sent: [] };
  wsRef.ws = ws;

  const r1 = svc.startRun(ws, mc, '第一条', 'conv-x');
  assert.ok(!r1.rejected, '第一次提交应该被接受');

  const r2 = svc.startRun(ws, mc, '第二条', 'conv-x');
  assert.equal(r2.queued, true, '同会话并发应排队，不再直接丢弃');
  assert.ok(ws.sent.some((m) => m.type === 'queued' && m.position === 1), '要告诉用户排在第几位');

  svc.stopTask('conv-x');
  assert.ok(ws.sent.some((m) => m.type === 'done' && /已取消排队/.test(String(m.reason || ''))),
    '停止要连排队的一起取消，不能让队列里那条自己跑起来');
  assert.equal(svc.isRunning('conv-x'), true, 'cancel 没生效前仍占着锁（这是允许的宽限期）');

  // 兜底定时器 2.5s
  await new Promise((r) => setTimeout(r, 2800));
  assert.equal(svc.isRunning('conv-x'), false, '兜底必须解锁，否则会话永久报废');
  assert.ok(statuses.some(([id, s]) => id === 'conv-x' && s === 'done'));
  assert.ok(appended.some((m) => /已停止/.test(String(m.content))));

  const r3 = svc.startRun(ws, mc, '第三条', 'conv-x');
  assert.ok(!r3.rejected, '解锁后必须能继续发消息');
  svc.stopTask('conv-x');
});
