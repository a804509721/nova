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

test('绝对路径不会被当成项目内路径', () => {
  const outside = path.resolve(root, '..', 'outside.txt');
  assert.strictEqual(resolveInside(root, outside), null);
  if (process.platform === 'win32') {
    assert.strictEqual(resolveInside(root, 'C:/Windows/System32/drivers/etc/hosts'), null);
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
