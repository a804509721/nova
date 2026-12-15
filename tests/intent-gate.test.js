'use strict';
// Intent gate regression. Target incident: session 335dd54fe9a9 where a yes/no
// confirmation ("you have no sandbox, right?") triggered 294 lines of code + 21
// tests + a commit. The gate must route answer/chat/unclear to zero-tool mode.
const test = require('node:test');
const assert = require('node:assert');
const { classifyIntent, toolMaskFor, systemHintFor, EVAL_RE } = require('../apps/shell/src/intent-gate');

const cases = [
  ['你现在没有沙箱机制是吧', 'answer'],
  ['嗯？', 'answer'],
  ['解释下bubblewrap 他和docker 有什么区别', 'answer'],
  ['你现在记忆怎么样了', 'answer'],
  ['你变成傻逼了', 'answer'],
  ['你觉得你和jarvis 有很多差距', 'answer'],
  ['你刚才对的一个都没有改啊', 'unclear'],
  ['弄吧', 'execute'],
  ['画个马', 'execute'],
  ['继续', 'execute'],
  ['帮我改一下', 'execute'],
  ['用 svg 画一个极简的心形', 'execute'],
];

test('classifyIntent routes real session utterances correctly', () => {
  for (const [text, want] of cases) {
    const r = classifyIntent(text);
    assert.equal(r.intent, want, `"${text}" -> ${r.intent}, want ${want}`);
    assert.ok(r.confidence > 0 && r.confidence <= 1, `confidence in range: ${text}`);
    assert.equal(r.source, 'rule');
  }
});

test('answer gets empty tool mask; unclear/execute get full (null)', () => {
  // 32f4925 起 unclear 保留全工具：摘空后模型会退回 DSML 文本协议手写工具调用，
  // 外壳只认结构化 tool_calls → 那坨标记直接当正文吐给用户，比给工具危险得多。
  assert.deepEqual(toolMaskFor('answer'), []);
  assert.equal(toolMaskFor('unclear'), null);
  assert.equal(toolMaskFor('execute'), null);
});

test('answer mode injects an explicit no-tool system hint', () => {
  const hint = systemHintFor('answer');
  assert.match(hint, /禁止调用任何工具/);
  assert.equal(systemHintFor('execute'), '');
});

test('empty / punctuation-only input is answer mode (never starts a run project)', () => {
  assert.equal(classifyIntent('').intent, 'answer');
  assert.equal(classifyIntent('？？？！！！').intent, 'answer');
});

test('EVAL_RE matches derogatory evaluation but not an execute command', () => {
  assert.ok(EVAL_RE.test('你变成傻逼了'));
  assert.ok(!EVAL_RE.test('帮我改成傻逼模式'));
});

// 会话 6a42032412cb：「请制作一个单文件 HTML…」被判 unclear，用户催「？」被判 answer
// 摘空工具，模型只能甩源码，用户再说「我要直接能预览的啊」。三类都必须判执行。
test('artifact requests and follow-up nudges route to execute', () => {
  for (const text of [
    '请制作一个单文件 HTML，使用内嵌 SVG 绘制鹈鹕骑自行车',
    '帮我做个网页',
    '生成一个可视化小工具',
    '写个html页面',
    '画一个 SVG 动画',
    '搭个看板',
  ]) {
    assert.equal(classifyIntent(text).intent, 'execute', `artifact request "${text}"`);
  }
  // 承接上一轮产物：纯标点催促、短催促都是 execute（有工具才能写画布）
  const worked = { lastAssistantWorked: true };
  for (const text of ['？', '我要直接能预览的啊', '源码呢', '继续']) {
    assert.equal(classifyIntent(text, worked).intent, 'execute', `nudge "${text}"`);
  }
  // 没有上一轮产出时，这些仍是 answer / 咨询
  assert.equal(classifyIntent('？').intent, 'answer');
  assert.equal(classifyIntent('你好').intent, 'answer');
  assert.equal(classifyIntent('预览这个功能怎么做').intent, 'answer');
  assert.equal(classifyIntent('应用有哪些').intent, 'answer');
  assert.equal(classifyIntent('网页应用是什么').intent, 'answer');
});
