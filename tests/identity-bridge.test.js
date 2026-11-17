'use strict';
// 身份块桥回归（P0.1 的验收面：一处漂移比十处缺失更危险）。
//
// 要证明的三件事：
//   1. Node 侧拿到的块**就是**内核 identity.py 的输出——逐字节相同，不是"意思一样"；
//   2. 格式只有一种（## Who You Are (SOUL.md)），旧的中文措辞不许回来；
//   3. 人改了文件，下一次调用立刻看到新内容（缓存键挂 mtime，不是 TTL）。
//
// 第 1 条是这份测试的全部理由：只要 Node 又开始自己拼字符串，
// 对话路径和 agent 路径就会再次说两种话，而这条测试会立刻红。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { identityBlock, identityText, identityFingerprint, _clearIdentityCache, SCRIPT } =
  require('../apps/shell/src/identity-bridge');
const { workingPython } = require('../apps/shell/src/kernel-entry');
const { buildChatSystemPrompt, NOVA_PERSONA } = require('../apps/shell/src/persona');

const cleanups = [];
test.after(() => {
  for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

function dir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-ident-'));
  cleanups.push(d);
  return d;
}

function writeFile(base, name, text) {
  const d = path.join(base, '.nova');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, name), text, 'utf8');
}

/** 直接跑 identity-block.py，作为"内核说的原话"。 */
function pythonBlock({ workspace, home, budget }) {
  const py = workingPython();
  assert.ok(py, '本机没有可用 Python，这条测试必须真跑内核脚本，不能跳过');
  const args = [...py.slice(1), SCRIPT, '--workspace', workspace, '--home', home];
  if (budget) args.push('--budget', String(budget));
  const r = spawnSync(py[0], args, { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.strictEqual(r.status, 0, 'identity-block.py 退出码非 0：' + (r.stderr || ''));
  return JSON.parse(String(r.stdout || '').trim());
}

/* ---------------- 单一事实源 ---------------- */

test('Node 的块与内核 identity.py 输出逐字节相同', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', '你是 Nova。\n直接回答，不要客套。\n');
  writeFile(home, 'USER.md', '- 用户叫老王（2026-11-17）\n- 偏好中文短句\n');

  _clearIdentityCache();
  const mine = identityBlock({ workspace: ws, home });
  const theirs = pythonBlock({ workspace: ws, home });

  assert.strictEqual(mine.block, theirs.block, '两条路径的注入块必须一字不差');
  assert.strictEqual(mine.sha256, theirs.sha256);
  assert.strictEqual(mine.soul.sha256, theirs.soul.sha256);
  assert.strictEqual(mine.user.sha256, theirs.user.sha256);
});

test('格式是内核那一套，旧的中文措辞不许回来', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', '说话直接');
  writeFile(home, 'USER.md', '用户偏好中文');

  _clearIdentityCache();
  const block = identityText({ workspace: ws, home });
  assert.match(block, /^## Who You Are \(SOUL\.md\)/, 'SOUL 段头必须与 format_block 一致');
  assert.match(block, /## About the User \(USER\.md\)/);
  assert.ok(!block.includes('【你是谁】'), '旧的 Node 侧措辞已经下线');
  assert.ok(!block.includes('【关于用户】'), '旧的 Node 侧措辞已经下线');
});

test('两个文件都没有时返回空块（不造默认人设）', () => {
  const ws = dir(), home = dir();
  _clearIdentityCache();
  const r = identityBlock({ workspace: ws, home });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.block, '');
  assert.strictEqual(r.sha256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    '空块的 sha256 也要稳定（否则前缀指纹会天天变）');
});

test('项目内 .nova 覆盖全局 ~/.nova（语义与内核一致）', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', '项目人格');
  writeFile(home, 'SOUL.md', '全局人格');
  _clearIdentityCache();
  const block = identityText({ workspace: ws, home });
  assert.ok(block.includes('项目人格'));
  assert.ok(!block.includes('全局人格'));
});

/* ---------------- 缓存 ---------------- */

test('文件改了，下一次调用立刻看到新内容（缓存键挂 mtime）', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', '版本一');
  _clearIdentityCache();
  assert.ok(identityText({ workspace: ws, home }).includes('版本一'));

  writeFile(ws, 'SOUL.md', '版本二');
  const after = identityText({ workspace: ws, home });
  assert.ok(after.includes('版本二'), '改了 SOUL.md 却还注入旧内容 = 人格改了没生效');
  assert.ok(!after.includes('版本一'));
});

test('同一个 workspace 重复取块走缓存（不再起子进程）', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', '稳定人格');
  _clearIdentityCache();
  const t0 = process.hrtime.bigint();
  identityBlock({ workspace: ws, home });
  const first = Number(process.hrtime.bigint() - t0) / 1e6;
  const t1 = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) identityBlock({ workspace: ws, home });
  const rest = Number(process.hrtime.bigint() - t1) / 1e6 / 20;
  assert.ok(rest < Math.max(first / 2, 1),
    `命中缓存应显著更快：首次 ${first.toFixed(1)}ms，之后均值 ${rest.toFixed(2)}ms`);
});

/* ---------------- 两条路径的一致性（P0.5 的 JS 侧） ---------------- */

test('对话路径与 agent 路径拼出同一个身份块', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', '你是 Nova，说话直接。');
  _clearIdentityCache();

  const chatPrompt = buildChatSystemPrompt({ workspace: ws });
  const agentBlock = identityText({ workspace: ws, home: os.homedir() });

  // 对话路径 = 默认文案 + 块；agent 路径直接拼块。块本身必须完全相同。
  assert.ok(chatPrompt.startsWith(NOVA_PERSONA), '默认人设永远在最前');
  assert.ok(chatPrompt.includes(agentBlock), '对话路径必须内嵌与 agent 路径逐字节相同的块');
});

/* ---------------- 中文与体积 ---------------- */

test('中文不进 cp936 的坑（UTF-8 往返无损）', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', '人格：直接、不客套、承认不知道');
  _clearIdentityCache();
  const block = identityText({ workspace: ws, home });
  assert.ok(block.includes('人格：直接、不客套、承认不知道'));
});

test('指纹给出三份 sha256（块 / SOUL / USER），供"人格变更可见"使用', () => {
  const ws = dir(), home = dir();
  writeFile(ws, 'SOUL.md', 'a');
  writeFile(home, 'USER.md', 'b');
  _clearIdentityCache();
  const fp = identityFingerprint({ workspace: ws, home });
  assert.match(fp.sha256, /^[0-9a-f]{64}$/);
  assert.match(fp.soul, /^[0-9a-f]{64}$/);
  assert.match(fp.user, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(fp.soul, fp.user);
});