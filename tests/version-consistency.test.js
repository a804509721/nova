'use strict';
// 版本与许可证一致性守卫。
//
// 这条测试存在的原因很具体：仓库里曾经同时存在四个版本号
// （根 package.json 0.1.0 / apps/shell 1.0.0 / pyproject 0.1.0 / 内核
// SERVER_VERSION 0.2.0），而根目录**根本没有 LICENSE 文件**——
// 只有 kernel/LICENSE（那还是上游 Nous Research 的声明）。
// 这类不一致没人会主动去查，只能靠测试钉住。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function rootVersion() {
  return JSON.parse(read('package.json')).version;
}
function shellVersion() {
  return JSON.parse(read(path.join('apps', 'shell', 'package.json'))).version;
}
function kernelVersion() {
  const m = read(path.join('kernel', 'pyproject.toml')).match(/^version\s*=\s*"([^"]+)"/m);
  return m && m[1];
}
function serverVersion() {
  const m = read(path.join('kernel', 'nova_kernel', 'core', 'acp_server.py')).match(/SERVER_VERSION\s*=\s*"([^"]+)"/);
  return m && m[1];
}

test('四个版本号必须一致', () => {
  const versions = {
    'package.json': rootVersion(),
    'apps/shell/package.json': shellVersion(),
    'kernel/pyproject.toml': kernelVersion(),
    'acp_server.SERVER_VERSION': serverVersion(),
  };
  const values = new Set(Object.values(versions));
  assert.strictEqual(values.size, 1,
    '版本号不一致：' + JSON.stringify(versions, null, 2));
  assert.ok([...values][0], '版本号不能为空');
});

test('版本号是语义化的 x.y.z', () => {
  assert.match(rootVersion(), /^\d+\.\d+\.\d+$/);
});

test('根目录必须有 LICENSE，且是 MIT', () => {
  const p = path.join(ROOT, 'LICENSE');
  assert.ok(fs.existsSync(p), '根目录缺 LICENSE——平台识别不出许可证');
  const txt = fs.readFileSync(p, 'utf8');
  assert.match(txt.split('\n')[0].trim(), /^MIT License$/);
  assert.match(txt, /Permission is hereby granted/);
});

test('各处的 license 字段都是 MIT', () => {
  assert.strictEqual(JSON.parse(read('package.json')).license, 'MIT');
  assert.strictEqual(JSON.parse(read(path.join('apps', 'shell', 'package.json'))).license, 'MIT');
  assert.match(read(path.join('kernel', 'pyproject.toml')), /^license\s*=\s*"MIT"/m);
});

test('上游声明仍然保留（衍生代码的 MIT 要求）', () => {
  const p = path.join(ROOT, 'kernel', 'LICENSE');
  assert.ok(fs.existsSync(p), 'kernel/LICENSE 被删了——那是 Nous Research 的版权声明，按 MIT 必须保留');
  assert.match(fs.readFileSync(p, 'utf8'), /Copyright \(c\) 2024 Nous Research/);
});

test('NOTICE 说明两个 LICENSE 的关系', () => {
  const txt = read('NOTICE.md');
  assert.match(txt, /kernel\/LICENSE/);
  assert.match(txt, /NousResearch\/hermes-agent/);
});

test('apps/shell 的 package.json 不是 npm init 残渣', () => {
  const pkg = JSON.parse(read(path.join('apps', 'shell', 'package.json')));
  assert.ok(pkg.description && pkg.description.length > 4, 'description 不该是空的');
  assert.notStrictEqual(pkg.license, 'ISC', '许可证要和根目录一致，别留 npm init 的 ISC');
  assert.ok(!pkg.scripts || !String(pkg.scripts.test || '').includes('no test specified'),
    '别留着 "Error: no test specified" 的假测试脚本');
});
