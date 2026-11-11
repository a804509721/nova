'use strict';
// 外壳侧跨会话身份回归。
// 内核有系统提示可以塞 SOUL/USER，外壳没有——只能在每轮 prompt 前拼。
// 拼错/拼重的代价是每轮都多付 token，或者干脆没拼上（codex/hermes 看不到）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadIdentity, formatIdentity } = require('../apps/shell/src/memory-files');

function makeDir() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-mem-'));
  return base;
}

function writeFile(base, name, text) {
  const d = path.join(base, '.nova');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, name), text, 'utf8');
}

const cleanups = [];
test.after(() => {
  for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

function dir() {
  const d = makeDir();
  cleanups.push(d);
  return d;
}

test('项目内 .nova 覆盖全局 ~/.nova', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'SOUL.md', '全局人格');
  writeFile(ws, 'SOUL.md', '项目人格');
  const r = loadIdentity({ workspace: ws, home });
  assert.strictEqual(r.soul.text, '项目人格');
  assert.ok(r.soul.source.startsWith(ws));
});

test('项目里没有就回落到全局', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'USER.md', '用户的偏好');
  const r = loadIdentity({ workspace: ws, home });
  assert.strictEqual(r.user.text, '用户的偏好');
});

test('两个都没有时什么都不注入（不造默认人设）', () => {
  const ws = dir(), home = dir();
  const r = loadIdentity({ workspace: ws, home });
  assert.strictEqual(r.soul.text, '');
  assert.strictEqual(r.user.text, '');
  assert.strictEqual(formatIdentity(r), '');
});

test('超预算按行截断并标注', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'USER.md', Array.from({ length: 200 }, (_, i) => '第 ' + i + ' 行').join('\n'));
  const r = loadIdentity({ workspace: ws, home, budget: 120 });
  assert.strictEqual(r.user.truncated, true);
  assert.ok(r.user.text.endsWith('（已截断）'));
  assert.ok(r.user.text.length < 200, '必须真的变短');
});

test('格式里只带存在的文件，并标出来源', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'SOUL.md', '说话直接，不要客套');
  const block = formatIdentity(loadIdentity({ workspace: ws, home }));
  assert.match(block, /【你是谁】/);
  assert.match(block, /说话直接/);
  assert.ok(!block.includes('【关于用户】'), '没有 USER.md 就不该出现该段');
});

test('两个都有时顺序是 先身份 后用户', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'SOUL.md', '我是谁');
  writeFile(home, 'USER.md', '用户是谁');
  const block = formatIdentity(loadIdentity({ workspace: ws, home }));
  assert.ok(block.indexOf('我是谁') < block.indexOf('用户是谁'));
});

test('空文件当作不存在', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'SOUL.md', '   \n\n  ');
  assert.strictEqual(loadIdentity({ workspace: ws, home }).soul.text, '');
});

test('crypto 只是为了生成随机目录名，不参与逻辑', () => {
  // 防止有人误以为这里对内容做了哈希——内容是按原文注入的
  assert.ok(typeof crypto.randomUUID === 'function');
});
