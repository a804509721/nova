// #13 画布产物：存取、看板规范化、大小限制、权限
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createArtifacts, MAX_BODY } = require('../apps/shell/src/artifacts');

function mk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-art-'));
  let t = 1_700_000_000_000;
  const a = createArtifacts({ dataDir: dir, now: () => t++ });
  return { a, dir };
}

test('保存长文 → 列表 → 读取，内容一致', () => {
  const { a } = mk();
  const saved = a.save({ convId: 'c1', kind: 'markdown', title: '会议纪要', body: '# 你好' });
  assert.equal(saved.id.length, 10);
  const list = a.list('c1');
  assert.equal(list.length, 1);
  assert.equal(list[0].title, '会议纪要');
  assert.equal(a.get('c1', saved.id).body, '# 你好');
});

test('文件权限 0600', () => {
  const { a, dir } = mk();
  a.save({ convId: 'c1', kind: 'markdown', title: 'x', body: 'y' });
  const f = path.join(dir, 'artifacts', 'c1');
  const name = fs.readdirSync(f)[0];
  // Windows 没有 Unix 权限位语义，chmod(0600) 是 no-op；只在 POSIX 上断言
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(f, name)).mode & 0o777, 0o600);
  } else {
    assert.ok(fs.statSync(path.join(f, name)).isFile(), '产物必须落成普通文件');
  }
});

test('看板 body 会被规范化（列 ≤12、卡 ≤100、字段转字符串）', () => {
  const { a } = mk();
  const cols = Array.from({ length: 20 }, (_, i) => ({ title: 'col' + i, cards: [1, 2, { x: 1 }] }));
  const s = a.save({ convId: 'c1', kind: 'board', title: 'b', body: { columns: cols } });
  assert.equal(s.body.columns.length, 12);
  assert.equal(s.body.columns[0].cards[0], '1');
  assert.equal(typeof s.body.columns[0].cards[2], 'string');
});

test('看板 body 不是合法结构 → 报错而不是写坏数据', () => {
  const { a } = mk();
  assert.throws(() => a.save({ convId: 'c1', kind: 'board', body: { nope: 1 } }), /columns/);
  assert.throws(() => a.save({ convId: 'c1', kind: 'board', body: '{bad json' }), /JSON/);
  assert.equal(a.list('c1').length, 0);
});

test('未知 kind / 超长内容被拒', () => {
  const { a } = mk();
  assert.throws(() => a.save({ convId: 'c1', kind: 'video', body: '' }), /kind/);
  assert.throws(() => a.save({ convId: 'c1', kind: 'markdown', body: 'x'.repeat(MAX_BODY + 1) }), /KB/);
});

test('同 id 再存 = 更新，createdAt 保留、updatedAt 变', () => {
  const { a } = mk();
  const one = a.save({ convId: 'c1', kind: 'markdown', title: 't', body: 'v1' });
  const two = a.save({ convId: 'c1', id: one.id, kind: 'markdown', title: 't', body: 'v2' });
  assert.equal(two.createdAt, one.createdAt);
  assert.ok(two.updatedAt > one.updatedAt);
  assert.equal(a.list('c1').length, 1);
  assert.equal(two.body, 'v2');
});

test('删除后列表为空；删不存在的返回错误', () => {
  const { a } = mk();
  const s = a.save({ convId: 'c1', kind: 'markdown', title: 't', body: 'v' });
  assert.equal(a.remove('c1', s.id).ok, true);
  assert.equal(a.list('c1').length, 0);
  assert.equal(a.remove('c1', 'nope').ok, false);
});

test('convId / id 里的路径穿越被剥掉，不会写出目录外', () => {
  const { a, dir } = mk();
  const s = a.save({ convId: '../../etc', kind: 'markdown', title: 't', body: 'v' });
  const files = [];
  (function walk(d) { for (const n of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, n.name);
    n.isDirectory() ? walk(p) : files.push(p);
  } })(path.join(dir, 'artifacts'));
  assert.equal(files.length, 1);
  assert.ok(files[0].startsWith(path.join(dir, 'artifacts')), '必须落在 dataDir/artifacts 里');
  assert.equal(a.get('../../etc', s.id).body, 'v');
});

test('不同会话的画布互不可见', () => {
  const { a } = mk();
  a.save({ convId: 'c1', kind: 'markdown', title: 'a', body: '1' });
  a.save({ convId: 'c2', kind: 'markdown', title: 'b', body: '2' });
  assert.deepEqual(a.list('c1').map(x => x.title), ['a']);
  assert.deepEqual(a.list('c2').map(x => x.title), ['b']);
});