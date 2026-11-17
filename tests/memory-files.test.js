'use strict';
// 外壳侧人设读写回归。
//
// 这个文件曾经测的是"Node 自己解析 SOUL.md/USER.md 对不对"——那是错的方向：
// 解析一度在 Node（memory-files.js）和 Python（identity.py）各写一遍，预算 2048
// 都写了两份，拼接措辞早就漂了（【你是谁】 vs ## Who You Are）。
// 现在规则是「一份事实源」：解析只在 identity.py，Node 只写不解析。
//
// 所以这里第一组测试断言的是**反面**：这些解析函数必须不存在。
// 真正的注入块由 tests/identity-bridge.test.js 与 Python 逐字节比对。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const memoryFiles = require('../apps/shell/src/memory-files');
const { readIdentityRaw, saveIdentity, EDIT_CAP, pathFor } = memoryFiles;

function dir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-mem-'));
  cleanups.push(d);
  return d;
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

/* ---------------- 单一事实源：Node 只写不解析 ---------------- */

test('外壳不再自行解析身份文件（loadIdentity / formatIdentity 必须不存在）', () => {
  // 它们一旦回来，就又会有"两个我说两种话"的机会：
  // 对话路径一套格式、agent 路径一套格式，而且没人会同时改两处。
  assert.strictEqual(memoryFiles.loadIdentity, undefined, 'Node 侧解析必须下线，改 identity.py');
  assert.strictEqual(memoryFiles.formatIdentity, undefined, 'Node 侧拼接必须下线，改 format_block');
  assert.strictEqual(memoryFiles.readLimited, undefined, '截断预算只在 identity.py 里有一份');
  assert.strictEqual(memoryFiles.candidates, undefined, '候选路径也归 identity.py（candidates 同名函数）');
});

test('预算常量不在 Node 侧重复定义', () => {
  // 以前两边各写 DEFAULT_BUDGET = 2048。留下副本就等于留下漂移的入口。
  assert.strictEqual(memoryFiles.DEFAULT_BUDGET, undefined,
    '身份预算的事实源是 kernel/nova_kernel/core/identity.py');
});

/* ---------------- 设置页读写（仍然归 Node：它是 UI 的后端） ---------------- */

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

test('saveIdentity 用原子写（写完不留 .tmp）', () => {
  const ws = dir(), home = dir();
  saveIdentity({ workspace: ws, home, scope: 'workspace', soul: 'x' });
  assert.ok(!fs.existsSync(path.join(ws, '.nova', 'SOUL.md.tmp')));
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
  const long = 'y'.repeat(EDIT_CAP); // 设置页要能编辑全文，所以这里不能被截断
  writeFile(ws, 'SOUL.md', long);
  const r = readIdentityRaw({ workspace: ws, home });
  assert.strictEqual(r.content.soul.length, long.length);
  assert.strictEqual(r.paths.soul.workspaceExists, true);
  assert.ok(r.paths.soul.workspace.includes('.nova'));
  assert.ok(r.paths.soul.global.includes('.nova'));
});

test('项目内没有时，readIdentityRaw 回落到全局内容', () => {
  const ws = dir(), home = dir();
  writeFile(home, 'USER.md', '全局偏好');
  const r = readIdentityRaw({ workspace: ws, home });
  assert.strictEqual(r.content.user, '全局偏好');
  assert.strictEqual(r.content.userScope, 'global');
  assert.strictEqual(r.paths.user.workspaceExists, false);
});

test('pathFor：workspace 与 global 落在不同根上', () => {
  const ws = dir(), home = dir();
  assert.strictEqual(pathFor('workspace', 'SOUL.md', ws, home), path.join(ws, '.nova', 'SOUL.md'));
  assert.strictEqual(pathFor('global', 'SOUL.md', ws, home), path.join(home, '.nova', 'SOUL.md'));
});