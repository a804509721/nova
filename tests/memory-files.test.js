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

/* ---------------- 设置页读写（人设与记忆） ---------------- */

const { readIdentityRaw, saveIdentity, EDIT_CAP } = require('../apps/shell/src/memory-files');

test('saveIdentity 写项目内 .nova，并留下 .bak', () => {
  const ws = dir(), home = dir();
  const r1 = saveIdentity({ workspace: ws, home, scope: 'workspace', soul: 'v1' });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(fs.readFileSync(path.join(ws, '.nova', 'SOUL.md'), 'utf8'), 'v1');

  const r2 = saveIdentity({ workspace: ws, home, scope: 'workspace', soul: 'v2' });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(fs.readFileSync(path.join(ws, '.nova', 'SOUL.md'), 'utf8'), 'v2');
  assert.strictEqual(fs.readFileSync(path.join(ws, '.nova', 'SOUL.md.bak'), 'utf8'), 'v1',
    '改之前要留一份备份——手滑清空等于抹掉人格');
});

test('saveIdentity 拒绝超长内容（而不是悄悄截断）', () => {
  const ws = dir(), home = dir();
  const r = saveIdentity({ workspace: ws, home, scope: 'workspace', soul: 'x'.repeat(EDIT_CAP + 1) });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /超过/);
  assert.ok(!fs.existsSync(path.join(ws, '.nova', 'SOUL.md')));
});

test('saveIdentity scope=global 写到 ~/.nova', () => {
  const ws = dir(), home = dir();
  saveIdentity({ workspace: ws, home, scope: 'global', user: '全局偏好' });
  assert.strictEqual(fs.readFileSync(path.join(home, '.nova', 'USER.md'), 'utf8'), '全局偏好');
  assert.ok(!fs.existsSync(path.join(ws, '.nova', 'USER.md')));
});

test('readIdentityRaw 返回完整内容（不截断）并给出两个落点', () => {
  const ws = dir(), home = dir();
  const long = 'y'.repeat(EDIT_CAP); // 设定页要能编辑全文，所以这里不能被截断
  writeFile(ws, 'SOUL.md', long);
  const r = readIdentityRaw({ workspace: ws, home });
  assert.strictEqual(r.content.soul.length, long.length);
  assert.strictEqual(r.paths.soul.workspaceExists, true);
  assert.ok(r.paths.soul.workspace.includes('.nova'));
  assert.ok(r.paths.soul.global.includes('.nova'));
});

test('项目内没有时，readIdentityRaw 回落到全局内容', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'USER.md', '全局内容');
  const r = readIdentityRaw({ workspace: ws, home });
  assert.strictEqual(r.content.user, '全局内容');
  assert.strictEqual(r.content.userScope, 'global');
  assert.strictEqual(r.paths.user.workspaceExists, false);
  assert.strictEqual(r.paths.user.globalExists, true);
});
