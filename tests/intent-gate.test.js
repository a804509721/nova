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

test('answer + unclear get empty tool mask; execute gets full (null)', () => {
  assert.deepEqual(toolMaskFor('answer'), []);
  assert.deepEqual(toolMaskFor('unclear'), []);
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
