'use strict';
// 人格注入回归。
//
// 真实事故：用户问「你是谁」，Nova 答「我是 DeepSeek，由深度求索公司创造的 AI 助手」。
// 根因（纯对话模式时代）：agent 路径由内核注入 "You are Nova"，但纯对话路径
// 只发了 [user]，一条 system 都没有 —— 模型按训练身份作答。
//
// 现在 Nova 统一为 agent 单模式，协议层不再直连模型；人设由内核注入、
// 对外 OpenAI 兼容网关仍复用 persona 模块。钉三件事：
//   1. 人设有名字、有"不猜厂商"、有"磁盘文件不定义你是谁"三条锚点
//   2. withPersona 会补 system，且不会重复注入
//   3. 源码守卫：协议层不得把纯对话调用偷偷加回来
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { NOVA_PERSONA, buildChatSystemPrompt, withPersona } = require('../apps/shell/src/persona');

const fakeCtx = () => ({
  config: { defaultProject: path.join(os.tmpdir(), 'nova-persona-ws') },
  store: { listProjects: () => ({ current: null, projects: [] }) },
});

test('人设锚点：名字是 Nova，且禁止自称底层模型/厂商', () => {
  assert.match(NOVA_PERSONA, /You are Nova/);
  assert.match(NOVA_PERSONA, /Never introduce yourself as/i);
  // 必须显式列出常见会被误认的名字，否则模型仍可能"顺口"自报家门
  for (const name of ['DeepSeek', 'ChatGPT', 'Claude', 'Qwen', 'MiniMax']) {
    assert.ok(NOVA_PERSONA.includes(name), '人设里没点名 ' + name + '，模型容易自报家门');
  }
  assert.match(NOVA_PERSONA, /never claim Nova was made by a specific company/i);
});

test('自身可访问：人设允许查看和修改自己的安装（含 models.json）', () => {
  assert.match(NOVA_PERSONA, /full access to your own installation/i);
  assert.match(NOVA_PERSONA, /models\.json/);
  assert.doesNotMatch(NOVA_PERSONA, /never define who you are/i);
});

test('buildChatSystemPrompt 永不为空，且能拼上用户写的 SOUL.md', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-persona-'));
  try {
    const plain = buildChatSystemPrompt({ ...fakeCtx(), workspace: ws });
    assert.ok(plain.length > 200);
    assert.match(plain, /You are Nova/);

    fs.mkdirSync(path.join(ws, '.nova'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.nova', 'SOUL.md'), '说话简短，喜欢用表格。', 'utf8');
    const withSoul = buildChatSystemPrompt({ ...fakeCtx(), workspace: ws });
    assert.match(withSoul, /喜欢用表格/, 'SOUL.md 应当被拼进人设（用户写的人设优先）');
    assert.match(withSoul, /You are Nova/, '追加 SOUL 不能把人设本身挤掉');
  } finally {
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
  }
});

test('withPersona：补一条 system，且不重复注入', () => {
  const msgs = withPersona([{ role: 'user', content: '你是谁' }], fakeCtx());
  assert.strictEqual(msgs.length, 2);
  assert.strictEqual(msgs[0].role, 'system');
  assert.match(msgs[0].content, /You are Nova/);
  assert.strictEqual(msgs[1].content, '你是谁', '用户消息必须原样保留');

  const already = withPersona([
    { role: 'system', content: '自定义人设' },
    { role: 'user', content: 'hi' },
  ], fakeCtx());
  assert.strictEqual(already.length, 2, '已有 system 时不能再塞一条');
  assert.strictEqual(already[0].content, '自定义人设');

  // 空数组 / 非数组也要能兜住，别让对话路径因为参数形状崩掉
  assert.strictEqual(withPersona([], fakeCtx()).length, 1);
  assert.strictEqual(withPersona(null, fakeCtx()).length, 1);
});

test('源码守卫：ws-handler 不再直连对话模型', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'ws-handler.js'), 'utf8');
  assert.ok(!src.includes('withPersona('), '单模式下协议层不应再组装聊天消息');
  assert.ok(!src.includes('streamOpenAIChat('), '单模式下协议层不应再流式调模型');
  assert.ok(!src.includes("require('./persona')"), '协议层不该再依赖 persona 模块');
});

test('源码守卫：不得出现裸发 [user] 的模型调用', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'ws-handler.js'), 'utf8');
  assert.doesNotMatch(src, /streamOpenAIChat\(modelCfg, \[\{ role: 'user', content: rawPrompt \}\]/,
    '又出现"只发一条 user 消息"的写法了——那等于把人设丢掉');
  assert.doesNotMatch(src, /streamOpenAIChat\(modelCfg, messages,/,
    'chat 分支要用 withPersona(messages) 包裹后再发');
});
