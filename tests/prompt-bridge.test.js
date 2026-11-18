// 微信/文本渠道的审批与 ask_user 桥接
const { test } = require('node:test');
const assert = require('node:assert');
const { parseApprovalAnswer, formatApprovalPrompt, formatAskPrompt, createVirtualWs } =
  require('../apps/shell/src/channels/prompt-bridge');

test('审批回复：1/2/3 允许、0 拒绝，其余不算答案', () => {
  assert.deepEqual(parseApprovalAnswer('1'), { handled: true, allow: true, scope: 'once' });
  assert.deepEqual(parseApprovalAnswer('2'), { handled: true, allow: true, scope: 'session' });
  assert.deepEqual(parseApprovalAnswer('3'), { handled: true, allow: true, scope: 'always' });
  assert.deepEqual(parseApprovalAnswer('0'), { handled: true, allow: false, scope: 'once' });
});

test('自然语言也认：同意/允许/拒绝/不用了/yes/no', () => {
  assert.equal(parseApprovalAnswer('同意').allow, true);
  assert.equal(parseApprovalAnswer('允许').allow, true);
  assert.equal(parseApprovalAnswer('可以').allow, true);
  assert.equal(parseApprovalAnswer('yes').allow, true);
  assert.equal(parseApprovalAnswer('拒绝').allow, false);
  assert.equal(parseApprovalAnswer('不用了，换个方式').handled, false);
  assert.equal(parseApprovalAnswer('no').allow, false);
});

test('长句子 / 空串 不当成审批回复（否则一句话就被误判）', () => {
  assert.equal(parseApprovalAnswer('').handled, false);
  assert.equal(parseApprovalAnswer('帮我把这个脚本再跑一遍吧 顺便看看日志').handled, false);
});

test('审批提示里带命令、原因和选项', () => {
  const t = formatApprovalPrompt({ prompt: 'rm -rf /tmp/x', reason: '命中危险关键词', timeoutMs: 120000 });
  assert.match(t, /需要你确认/);
  assert.match(t, /rm -rf \/tmp\/x/);
  assert.match(t, /命中危险关键词/);
  assert.match(t, /1 允许一次/);
  assert.match(t, /120 秒/);
});

test('ask_user 提示带选项', () => {
  const t = formatAskPrompt({ question: '用哪个渠道？', options: ['飞书', '钉钉'] });
  assert.match(t, /用哪个渠道/);
  assert.match(t, /1\. 飞书/);
  assert.match(t, /2\. 钉钉/);
});

test('virtualWs：只收本会话事件，approval/askUser 会被回调（以前这两个被丢掉）', () => {
  const got = { text: '', usage: null, done: null, approval: null, ask: null, err: null };
  const ws = createVirtualWs({
    convId: 'c1',
    onText: (t) => { got.text += t; },
    onUsage: (u) => { got.usage = u; },
    onDone: (e) => { got.done = e; },
    onError: (e) => { got.err = e; },
    onApproval: (e) => { got.approval = e; },
    onAskUser: (e) => { got.ask = e; },
  });
  assert.equal(ws.readyState, 1);
  assert.equal(ws.__virtual, true);

  ws.send(JSON.stringify({ type: 'delta', convId: 'c1', text: '你' }));
  ws.send(JSON.stringify({ type: 'delta', convId: 'c1', text: '好' }));
  ws.send(JSON.stringify({ type: 'usage', convId: 'c1', data: { in: 10 } }));
  ws.send(JSON.stringify({ type: 'approval', convId: 'c1', id: 'a1', prompt: 'rm -rf x' }));
  ws.send(JSON.stringify({ type: 'askUser', convId: 'c1', id: 'u1', question: '继续吗' }));
  ws.send(JSON.stringify({ type: 'done', convId: 'c1', rc: 0 }));
  // 别的会话的事件不该串进来
  ws.send(JSON.stringify({ type: 'delta', convId: 'c2', text: '不该出现' }));

  assert.equal(got.text, '你好');
  assert.deepEqual(got.usage, { in: 10 });
  assert.equal(got.approval.id, 'a1');
  assert.equal(got.ask.question, '继续吗');
  assert.equal(got.done.rc, 0);
  assert.equal(got.err, null);
});

test('坏 JSON 不会把渠道打崩', () => {
  const ws = createVirtualWs({ convId: 'c1', onText: () => { throw new Error('不该被调用'); } });
  assert.doesNotThrow(() => ws.send('不是 json'));
});
