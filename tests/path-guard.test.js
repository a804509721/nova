'use strict';
// 路径边界回归：项目内相对路径必须留在项目根内，`~` / 绝对路径 / `..` / 符号链接一律拒绝
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveInside } = require('../apps/shell/src/path-guard');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-guard-'));

test.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });

test('项目内正常路径可解析', () => {
  assert.strictEqual(resolveInside(root, 'a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.strictEqual(resolveInside(root, '/a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.strictEqual(resolveInside(root, ''), root);
});

test('`~` 不做家目录展开，直接拒绝', () => {
  assert.strictEqual(resolveInside(root, '~/secret.txt'), null);
  assert.strictEqual(resolveInside(root, '~'), null);
  assert.strictEqual(resolveInside(root, '~\\secret.txt'), null);
});

test('`..` 越界被拒绝，项目内折返仍可用', () => {
  assert.strictEqual(resolveInside(root, '../escape.txt'), null);
  assert.strictEqual(resolveInside(root, 'a/../../escape.txt'), null);
  assert.strictEqual(resolveInside(root, 'a/../b.txt'), path.join(root, 'b.txt'));
});

test('绝对路径一律按项目内路径处理，结果永不落到项目根外', () => {
  // 注意与实现对齐：path-guard 的约定是「开头的 / 或 \ 剥掉后当相对路径」
  // （见第 16 行的 /a/b.txt → root/a/b.txt）。所以绝对路径不会被拒绝，
  // 而是被收进项目根 —— 这条测试要钉的是「无论如何不会落到根外」。
  const outside = path.resolve(root, '..', 'outside.txt');
  const got = resolveInside(root, outside);
  assert.ok(got === null || got === root || got.startsWith(root + path.sep), '落到项目根外了: ' + got);
  if (process.platform === 'win32') {
    const w = resolveInside(root, 'C:/Windows/System32/drivers/etc/hosts');
    assert.ok(w === null || w.startsWith(root + path.sep), '落到项目根外了: ' + w);
  }
});

test('含 NUL 的路径被拒绝', () => {
  assert.strictEqual(resolveInside(root, 'a\0b.txt'), null);
});

test('符号链接指向项目外时被拒绝', { skip: process.platform === 'win32' && !process.env.NOVA_TEST_SYMLINK }, () => {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-outside-'));
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'x');
  const link = path.join(root, 'link');
  try { fs.symlinkSync(outsideDir, link, 'dir'); } catch { return; }
  assert.strictEqual(resolveInside(root, 'link/secret.txt'), null);
  try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
});
