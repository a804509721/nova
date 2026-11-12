'use strict';
// 快照读写（外壳侧）回归。
//
// 这里钉的是**磁盘格式契约**：manifest.json 的字段名与 blobs/<sha1> 的布局由内核
// `kernel/nova_kernel/core/checkpoint.py` 定义。外壳为了同步返回列表/预览重写了
// 读写部分，两边字段一旦漂移，界面上会"看得见快照但回滚不了"——所以用手写
// manifest 把格式固定住，内核改字段这里先红。
//
// 另外钉住三条安全默认：预览不写盘、回滚不删新建文件（除非显式）、坏快照不
// 让整页报错。
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ckpt = require('../apps/shell/src/checkpoint-store');

const cleanups = [];
test.after(() => {
  for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

function tmpWs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-ckptstore-'));
  cleanups.push(base);
  return base;
}

const sha1 = buf => crypto.createHash('sha1').update(buf).digest('hex');

/** 按内核的格式手写一份快照：manifest + blobs。 */
function writeSnapshot(ws, { id = '20260101-000000-abc123', label = 'auto: test', created = Date.now(), files = {} } = {}) {
  const store = path.join(ws, '.nova', 'checkpoints');
  const blobs = path.join(store, 'blobs');
  fs.mkdirSync(blobs, { recursive: true });
  const entries = [];
  let total = 0;
  for (const [rel, content] of Object.entries(files)) {
    const buf = Buffer.from(content, 'utf8');
    const h = sha1(buf);
    fs.writeFileSync(path.join(blobs, h), buf);
    entries.push({ path: rel, sha1: h, size: buf.length, stored: true });
    total += buf.length;
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
  }
  fs.mkdirSync(path.join(store, id), { recursive: true });
  fs.writeFileSync(path.join(store, id, 'manifest.json'), JSON.stringify({
    id, created, label, root: ws, files: entries.length, bytes: total,
    truncated: false, skipped_big: [], entries,
  }, null, 2));
  return id;
}

test('list 读得懂内核写的 manifest，并按时间倒序', () => {
  const ws = tmpWs();
  const a = writeSnapshot(ws, { id: '20260101-000000-aaaaaa', created: 1000, files: { 'a.txt': 'a' } });
  const b = writeSnapshot(ws, { id: '20260102-000000-bbbbbb', created: 2000, files: { 'b.txt': 'b' } });
  const items = ckpt.list(ws);
  assert.deepStrictEqual(items.map(i => i.id), [b, a], '最新的必须在最前');
  assert.strictEqual(items[0].files, 1);
});

test('list 跳过坏目录，不因为一个半成品让整页报错', () => {
  const ws = tmpWs();
  writeSnapshot(ws, { id: '20260101-000000-good00', files: { 'ok.txt': 'x' } });
  fs.mkdirSync(path.join(ws, '.nova', 'checkpoints', '20260101-000000-broken'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.nova', 'checkpoints', '20260101-000000-broken', 'manifest.json'), '{ not json');
  const items = ckpt.list(ws);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].id, '20260101-000000-good00');
});

test('preview 只算差异，不写盘', () => {
  const ws = tmpWs();
  const id = writeSnapshot(ws, { files: { 'src/a.js': 'v1\n' } });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'BROKEN\n');
  const p = ckpt.preview(ws, id);
  assert.deepStrictEqual(p.toRestore, ['src/a.js']);
  assert.strictEqual(p.unchanged, 0);
  assert.strictEqual(fs.readFileSync(path.join(ws, 'src', 'a.js'), 'utf8'), 'BROKEN\n', '预览不许改文件');
});

test('内容一致的文件不进待还原列表', () => {
  const ws = tmpWs();
  const id = writeSnapshot(ws, { files: { 'a.txt': 'same' } });
  const p = ckpt.preview(ws, id);
  assert.deepStrictEqual(p.toRestore, []);
  assert.strictEqual(p.unchanged, 1);
});

test('restore 把内容写回去', () => {
  const ws = tmpWs();
  const id = writeSnapshot(ws, { files: { 'src/a.js': 'v1\n' } });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'BROKEN\n');
  const r = ckpt.restore(ws, id);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.restored, 1);
  assert.strictEqual(fs.readFileSync(path.join(ws, 'src', 'a.js'), 'utf8'), 'v1\n');
});

test('默认不删快照之后新建的文件', () => {
  const ws = tmpWs();
  const id = writeSnapshot(ws, { files: { 'a.txt': 'x' } });
  const later = path.join(ws, 'new.txt');
  fs.writeFileSync(later, 'mine');
  fs.utimesSync(later, new Date(), new Date(Date.now() + 5000));
  ckpt.restore(ws, id);
  assert.ok(fs.existsSync(later), '默认不能删用户新建的文件');
});

test('removeCreated=true 才删新建文件', () => {
  const ws = tmpWs();
  const id = writeSnapshot(ws, { files: { 'a.txt': 'x' }, created: Date.now() - 60000 });
  const later = path.join(ws, 'new.txt');
  fs.writeFileSync(later, 'mine');
  const p = ckpt.preview(ws, id, { removeCreated: true });
  assert.ok(p.toDelete.includes('new.txt'), '比快照新的文件应被列为待删');
  const r = ckpt.restore(ws, id, { removeCreated: true });
  assert.strictEqual(r.deleted, 1);
  assert.ok(!fs.existsSync(later));
  assert.ok(fs.existsSync(path.join(ws, 'a.txt')), '原有文件不能被误删');
});

test('缺内容（blob 丢了）会单独列出来，而不是假装能还原', () => {
  const ws = tmpWs();
  const id = writeSnapshot(ws, { files: { 'a.txt': 'x' } });
  const blobDir = path.join(ws, '.nova', 'checkpoints', 'blobs');
  for (const f of fs.readdirSync(blobDir)) fs.unlinkSync(path.join(blobDir, f));
  const p = ckpt.preview(ws, id);
  assert.deepStrictEqual(p.missingBlob, ['a.txt']);
  assert.deepStrictEqual(p.toRestore, []);
});

test('latest 与显式 id 等价；没有快照时报可读错误', () => {
  const ws = tmpWs();
  assert.throws(() => ckpt.preview(ws, 'latest'), /还没有任何快照/);
  const id = writeSnapshot(ws, { files: { 'a.txt': 'x' } });
  assert.strictEqual(ckpt.preview(ws, 'latest').checkpoint, id);
  assert.throws(() => ckpt.preview(ws, '20990101-000000-deadbeef'), /找不到快照/);
});

test('快照里的绝对路径 / 越界路径不会写到工作区外', () => {
  const ws = tmpWs();
  const outside = path.join(os.tmpdir(), 'nova-ckpt-escape.txt');
  try { fs.unlinkSync(outside); } catch {}
  const store = path.join(ws, '.nova', 'checkpoints');
  const blobs = path.join(store, 'blobs');
  fs.mkdirSync(blobs, { recursive: true });
  const buf = Buffer.from('evil');
  const h = sha1(buf);
  fs.writeFileSync(path.join(blobs, h), buf);
  const id = '20260103-000000-evil00';
  fs.mkdirSync(path.join(store, id), { recursive: true });
  fs.writeFileSync(path.join(store, id, 'manifest.json'), JSON.stringify({
    id, created: Date.now(), label: 'evil', root: ws, files: 1, bytes: 4,
    entries: [{ path: '../../nova-ckpt-escape.txt', sha1: h, size: 4, stored: true }],
  }));
  const p = ckpt.preview(ws, id);
  assert.deepStrictEqual(p.toRestore, [], '越界路径必须被过滤');
  ckpt.restore(ws, id);
  assert.ok(!fs.existsSync(outside), '越界路径永远不该被写出去');
});
