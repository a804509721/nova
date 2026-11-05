// 协议契约：events.json 声明的每个请求，内核必须有对应 handler；
// 通知、反向请求与事件流字段两边都不能脱节。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const proto = JSON.parse(read('protocol/events.json'));
const kernel = read('kernel/nova_kernel/core/acp_server.py');
const adapter = read('apps/shell/src/agents/nova-kernel.adapter.js');
const shellEnhance = read('apps/shell/web/js/shell-enhance.js');

test('契约声明的 requests 在内核都有 _handle_ 实现', () => {
  const missing = Object.keys(proto.requests)
    .map(m => m.replace(/\//g, '_'))
    .filter(name => !kernel.includes(`_handle_${name}`));
  assert.deepEqual(missing, [], '内核缺少: ' + missing.join(', '));
});

test('通知字段覆盖 usage / 工具时间戳 / 状态', () => {
  assert.ok(proto.notifications['chat/streamDone'].includes('usage'));
  assert.ok(proto.notifications['chat/toolCall'].includes('at'));
  assert.ok(proto.notifications['chat/toolResult'].includes('status'));
  assert.ok(proto.reverseRequests['chat/approvalRequest']);
});

test('适配器把真实 usage、cancel、持久化 sessionId 接出来', () => {
  assert.match(adapter, /E\('usage', convId/);
  assert.match(adapter, /chat\/cancel/);
  assert.match(adapter, /storeV2\.setSessionId/);
  assert.match(adapter, /storeV2\.getSessionId/);
  assert.match(adapter, /durationMs/);
});

test('事件流类型声明与实现一致', () => {
  const declared = proto.eventStream.types;
  for (const t of ['message', 'tool_call', 'tool_result', 'approval', 'usage', 'run.start']) {
    assert.ok(declared.includes(t), '事件类型漏登记: ' + t);
  }
  assert.equal(proto.eventStream.file, 'data/events.jsonl');
});

test('前端不再按字符数推算 token，也不写死窗口', () => {
  assert.doesNotMatch(shellEnhance, /chars \/ 2\.6|131072|粗估|按文本长度估算/);
  assert.match(shellEnhance, /\/api\/insights/);
});
