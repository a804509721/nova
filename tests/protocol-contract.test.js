// 协议契约（双向）：events.json 不只是文档，它是两边唯一的对账口径。
//
// 老的 protocol.test.js 只查一个方向——「契约里写的，内核有没有实现」。
// 那一半永远绿，因为漏的方向恰好是没人查的方向：内核里真有 `chat/plan`、
// `chat/notice`、`chat/thinking`、`chat/toolRetry` 四个通知在跑，还有
// `chat/userInputRequest` 这条反向请求，契约里一个字都没有。前端照着契约
// 写，就会漏掉整整四个事件。
//
// 所以这里补上反方向：内核发的每一个方法名，契约必须有它；适配器 case 的
// 每一个方法名，内核必须真发过。任一侧多出来都算红。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const proto = JSON.parse(read('protocol/events.json'));
const kernel = read('kernel/nova_kernel/core/acp_server.py');
const agentLoop = read('kernel/nova_kernel/core/agent_loop.py');
const adapter = read('apps/shell/src/agents/nova-kernel.adapter.js');

const uniq = (arr) => [...new Set(arr)].sort();

// 内核用 `_handle_{method.replace('/', '_')}` 动态取 handler，
// 所以方法名只能从函数名反推。现有方法最多两段（chat/stream），
// 把第一个下划线还原成斜杠即可，不必猜。
const kernelHandlers = uniq(
  [...kernel.matchAll(/async def _handle_([a-z0-9_]+)\s*\(/g)]
    .map((m) => m[1].replace('_', '/'))
);

const kernelChatLiterals = uniq(
  [...kernel.matchAll(/"((?:chat|tools|session|usage|initialize|shutdown)\/[A-Za-z]+)"/g)]
    .map((m) => m[1])
);

const adapterCases = uniq(
  [...adapter.matchAll(/case '([^']+)':/g)]
    .map((m) => m[1])
    .filter((m) => m.includes('/'))
);

const declared = {
  requests: Object.keys(proto.requests),
  notifications: Object.keys(proto.notifications),
  reverseRequests: Object.keys(proto.reverseRequests),
};
const declaredAll = uniq([
  ...declared.requests,
  ...declared.notifications,
  ...declared.reverseRequests,
]);

test('① 契约声明的请求，内核都有 _handle_ 实现', () => {
  const missing = declared.requests.filter((m) => !kernelHandlers.includes(m));
  assert.deepEqual(missing, [], `内核缺实现：${missing.join(', ')}`);
});

test('② 内核实现的请求，契约都登记了（反方向）', () => {
  const undeclared = kernelHandlers.filter((m) => !declared.requests.includes(m));
  assert.deepEqual(undeclared, [], `契约漏登记内核方法：${undeclared.join(', ')}`);
});

test('③ 契约声明的通知/反向请求，内核里真有对应的发送点', () => {
  const missing = [...declared.notifications, ...declared.reverseRequests]
    .filter((m) => !kernelChatLiterals.includes(m) && !agentLoop.includes(m));
  assert.deepEqual(missing, [], `契约写了但内核没发：${missing.join(', ')}`);
});

test('④ 内核发的每个方法名，契约里都能查到（反方向）', () => {
  const undeclared = kernelChatLiterals.filter((m) => !declaredAll.includes(m));
  assert.deepEqual(undeclared, [], `内核在发契约里没有的方法：${undeclared.join(', ')}`);
});

test('⑤ 适配器 case 的每个通知，内核都真发过（防拼错静默丢弃）', () => {
  const phantom = adapterCases.filter((m) => !declaredAll.includes(m));
  assert.deepEqual(phantom, [], `适配器处理了不存在的方法：${phantom.join(', ')}`);
});

test('⑥ 内核发的每个通知，适配器都接得住（防收到但忽略）', () => {
  const dropped = declared.notifications.filter((m) => !adapterCases.includes(m));
  assert.deepEqual(dropped, [], `适配器没有 case（事件会静默丢掉）：${dropped.join(', ')}`);
});

test('⑦ 通知字段里 usage / 时间戳 / 状态 / verdict 都不能缺', () => {
  assert.ok(proto.notifications['chat/streamDone'].includes('usage'));
  assert.ok(proto.notifications['chat/toolCall'].includes('at'));
  assert.ok(proto.notifications['chat/toolResult'].includes('status'));
  assert.ok(proto.notifications['chat/completionVerdict'].includes('verdict'));
  assert.ok(proto.reverseRequests['chat/approvalRequest']);
});

test('⑧ 事件流类型声明覆盖前端真正会写进去的类型', () => {
  const types = proto.eventStream.types;
  for (const t of [
    'message', 'tool_call', 'tool_result', 'tool.retry', 'run.notice',
    'plan.update', 'approval', 'usage', 'verdict', 'run.start',
  ]) {
    assert.ok(types.includes(t), '事件类型漏登记: ' + t);
  }
  assert.equal(proto.eventStream.file, 'data/events.jsonl');
});
