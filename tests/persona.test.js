'use strict';
// 人格注入回归。
//
// 真实事故：用户问「你是谁」，Nova 答「我是 DeepSeek，由深度求索公司创造的 AI 助手」。
// 根因：agent 路径由内核注入 "You are Nova"，但**纯对话**路径（deepseek/qwen/minimax、
// 以及智能路由降级到对话模型）只发了 [user]，一条 system 都没有 —— 模型按训练身份作答。
//
// 钉三件事：
//   1. 人设有名字、有"不猜厂商"、有"磁盘文件不定义你是谁"三条锚点
//   2. withPersona 会补 system，且不会重复注入
//   3. ws-handler 的两条纯对话路径确实调用了 withPersona（源码守卫）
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
  assert.match(NOVA_PERSONA, /never define who you are/i);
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

test('源码守卫：ws-handler 的两条纯对话路径都必须带人设', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'ws-handler.js'), 'utf8');
  const calls = src.match(/withPersona\(/g) || [];
  assert.ok(calls.length >= 2,
    'ws-handler 里应有 2 处 withPersona（type=chat 分支 + 智能路由降级分支），实际: ' + calls.length);
  assert.match(src, /require\('\.\/persona'\)/, 'ws-handler 没引入 persona 模块');
});

test('源码守卫：纯对话调用不再裸发 [user]', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'ws-handler.js'), 'utf8');
  assert.doesNotMatch(src, /streamOpenAIChat\(modelCfg, \[\{ role: 'user', content: rawPrompt \}\]/,
    '又出现"只发一条 user 消息"的写法了——那等于把人设丢掉');
  assert.doesNotMatch(src, /streamOpenAIChat\(modelCfg, messages,/,
    'chat 分支要用 withPersona(messages) 包裹后再发');
});
