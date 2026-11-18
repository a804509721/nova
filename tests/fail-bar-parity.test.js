'use strict';
// 失败条「刷新前后一个样」回归（2026-11-17）：
// 同一条完成度校验失败，实时画的是「✗ 本次任务失败 + 短 reason + ↻重试」，
// 刷新后历史回放却把落库的长文案当普通正文渲染，看起来「内容变了」。
// 这里钉死：两条路径共用 renderRunFail；历史传 retry:false（刷新后
// lastAgentPrompt 已丢，不能放假按钮）；落库补存 failReason/elapsed。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const chat = read('apps/shell/web/js/views/chat.js');
const conv = read('apps/shell/web/js/views/conv.js');
const agentService = read('apps/shell/src/agent-service.js');

test('chat.js 导出共用的失败条渲染函数，且区分 retry', () => {
  assert.match(chat, /export function renderRunFail\(/, '必须有可复用的失败条渲染函数');
  assert.match(chat, /retry\s*\?.*rf-retry/, '只有 retry 为真才渲染重试按钮');
  assert.match(chat, /if\(retry\)\{[\s\S]*?\.onclick/, '重试按钮的点击绑定也要在 retry 分支内');
});

test('实时结束路径：失败条带可点的重试', () => {
  assert.match(chat, /renderRunFail\(\{[\s\S]*?retry:\s*true[\s\S]*?\}\)[\s\S]*?\n\s*\}/, 'endRun 的 failBar 分支应传 retry:true');
});

test('历史回放：rc=3 走失败条，且 retry:false 不放假按钮', () => {
  assert.match(conv, /Number\(m\.rc\)===3/, '历史渲染必须识别 rc=3 的校验失败');
  assert.match(conv, /renderRunFail\(\{[\s\S]*?retry:\s*false/, '历史回放必须传 retry:false');
  // rc=3 分支必须排在普通 assistant 正文分支之前，否则被正文吃掉
  const rc3 = conv.indexOf('Number(m.rc)===3');
  const plain = conv.indexOf("m.role==='assistant'&&m.mode!=='skip'");
  assert.ok(rc3 > 0 && plain > rc3, 'rc=3 失败分支必须早于普通正文分支');
});

test('历史失败原因取落库的短 reason，退回 content', () => {
  assert.match(conv, /m\.failReason\|\|m\.content/, '历史回放应优先用 failReason 保持文案一致');
});

test('落库校验失败时补存 failReason 与 elapsed', () => {
  assert.match(agentService, /rc:\s*3,[^\n]*elapsed,/, '失败消息要存 elapsed');
  assert.match(agentService, /failReason:\s*gate\.reason/, '失败消息要存短原因 failReason');
  // done 事件的 reason 仍是 gate.reason —— 实时与历史取自同一真值
  assert.match(agentService, /reason:\s*okRun\s*\?[\s\S]*?gate\.reason/, 'done.reason 仍来自 gate.reason');
});
