/* 渠道事件回归：微信发起的 run 广播给浏览器时必须带 channel 标记
 *
 * 前端靠这个标记判定"这不是我眼前这段对话在跑"（见 web/js/conv-route.js）。
 * 没有它，网页里的当前会话会被微信事件接管 —— 用户原话：
 * 「微信的回复为什么会在当前对话出现」。
 *
 * 同时守住反面：虚拟连接（微信"假 ws"）必须仍然收到事件。
 * 曾经 safeSend 里 broadcast 之后直接 return，微信永远收不到 delta/done，
 * 每条消息都只能等 8 分钟兜底超时，用户看到的是「（执行失败：超时）」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-chan-'));
process.env.NOVA_DATA_DIR = tmpRoot;

const createAgentService = require('../apps/shell/src/agent-service');

function makeService(bcast) {
  const store = {
    listProjects: () => ({ current: null, projects: [] }),
    listConversations: () => [],
    getConversation: () => ({ id: 'c1', messages: [] }),
    setConversationStatus: () => {},
    appendMessage: () => {},
    appendRunLog: () => {},
    upsertToolCall: () => {},
    emitEvent: () => {},
    addNotification: () => ({}),
    listMemory: () => [],
    setSessionId: () => {},
    getSessionId: () => null,
  };
  const utils = { shellQuote: (s) => JSON.stringify(s), safeSend: (ws, o) => ws.sent.push(o), findDanger: () => null };
  const svc = createAgentService({
    config: { dataDir: tmpRoot, defaultProject: tmpRoot, listenPort: 0 },
    store,
    models: { findModel: () => null },
    skills: { getApprovals: () => ({ mode: 'none' }) },
    utils,
    broadcast: (m) => bcast.push(m),
  });
  svc.registerAgent('never-done', () => ({ cancel() {} }));
  return svc;
}

test('微信通道的 run：广播带 channel=weixin，微信自己也照收', () => {
  const bcast = [];
  const svc = makeService(bcast);

  const fakeWs = {
    readyState: 1,
    __virtual: true,
    __channel: 'weixin',
    sent: [],
    send(obj) { this.sent.push(obj); },
  };
  const r = svc.startRun(fakeWs, { id: 'wx-run', type: 'never-done' }, '你好', 'conv-wx');
  assert.ok(!r.rejected, '微信发起的 run 不能被拒');

  const start = bcast.find((m) => m.type === 'start');
  assert.ok(start, 'start 事件要广播给浏览器（运行角标要用）');
  assert.equal(start.channel, 'weixin', '广播副本必须带 channel，前端才不会接管当前对话');
  assert.equal(start.convId, 'conv-wx');

  assert.ok(fakeWs.sent.some((m) => m.type === 'start'), '虚拟连接必须单独投递，否则微信收不到输出');
  assert.equal(fakeWs.sent[0].channel, undefined, '微信侧不需要 channel 字段');

  svc.stopTask('conv-wx');
});

test('网页发起的 run：事件不带 channel（照旧接管当前对话）', () => {
  const bcast = [];
  const svc = makeService(bcast);
  const ws = { readyState: 1, sent: [], send(obj) { this.sent.push(obj); } };

  svc.startRun(ws, { id: 'web-run', type: 'never-done' }, '你好', 'conv-web');
  const start = bcast.find((m) => m.type === 'start');
  assert.ok(start, '网页 run 的 start 也要广播');
  assert.equal(start.channel, undefined, '网页会话不该被打上渠道标记');

  svc.stopTask('conv-web');
});
