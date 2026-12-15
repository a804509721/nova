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

// 咨询句误伤修复：answer 拆成「摘工具」和「保留工具」两类。
// 线上 451 条样本，answer 90 条里至少 20 条是「能归档吗」「能弄成gif吗」这类求助，
// 旧规则一律摘空工具 → 模型只能嘴上回答。现在咨询句判 answer 但 stripTools=false。
test('consultation answer keeps tools; chat/eval answer strips tools', () => {
  const consult = [
    '左侧的对话记录太多了 能归档一些吗',
    '看不到啊 对话里面不能直接让我下载吗',
    '能弄成gif吗',
    '你能帮我找到免费的模型吗',
    '现在有什么免费的模型呢',
    '怎么才能测下改动的',
    '设计上是这样 你改不了吗',
  ];
  for (const text of consult) {
    const r = classifyIntent(text);
    assert.equal(r.intent, 'answer', `consult intent "${text}"`);
    assert.equal(r.stripTools, false, `consult keeps tools "${text}"`);
    assert.equal(toolMaskFor(r), null, `consult toolMask null "${text}"`);
    assert.equal(systemHintFor(r), '', `consult no no-tool hint "${text}"`);
  }
  // 规则没识别的求助落到 unclear/execute —— 这两类天然保留工具，同样达标。
  // 关键是不再出现「判 answer 且摘空工具」的误伤。
  for (const text of ['你把计划列出来吧', '左侧记录归档一些', '能弄成gif吗']) {
    assert.equal(toolMaskFor(classifyIntent(text)), null, `request keeps tools "${text}"`);
  }
  // 纯寒暄/评价/纯标点仍是严格 answer，摘空工具
  for (const text of ['你好', '不错', '是的', '你变成傻逼了', '？', '嗯？']) {
    const r = classifyIntent(text);
    assert.equal(r.intent, 'answer', `chat intent "${text}"`);
    assert.equal(r.stripTools, true, `chat strips tools "${text}"`);
    assert.deepEqual(toolMaskFor(r), [], `chat toolMask [] "${text}"`);
    assert.match(systemHintFor(r), /禁止调用任何工具/, `chat hint "${text}"`);
  }
  // 兼容旧的字符串调用
  assert.deepEqual(toolMaskFor('answer'), []);
  assert.match(systemHintFor('answer'), /禁止调用任何工具/);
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
