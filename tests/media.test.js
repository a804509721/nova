// #5 媒体收纳：体积上限、类型判定、索引、删除、路径安全
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMedia, kindOf } = require('../apps/shell/src/media');

function mk(maxBytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-media-'));
  let t = 1_700_000_000_000;
  return { m: createMedia({ dataDir: dir, maxBytes, now: () => t++ }), dir };
}

test('kindOf：image / video / audio / file', () => {
  assert.equal(kindOf('image/png'), 'image');
  assert.equal(kindOf('video/mp4'), 'video');
  assert.equal(kindOf('audio/mpeg'), 'audio');
  assert.equal(kindOf('application/pdf'), 'file');
  assert.equal(kindOf('', '.mp4'), 'video');
  assert.equal(kindOf('', '.mp3'), 'audio');
});

test('存 base64 → 有 url / kind / size，文件真的落盘', () => {
  const { m, dir } = mk();
  const buf = Buffer.from('hello media');
  const item = m.put({ name: 'clip.mp4', mime: 'video/mp4', data: buf.toString('base64') });
  assert.equal(item.kind, 'video');
  assert.equal(item.size, buf.length);
  assert.match(item.url, /^\/uploads\//);
  const onDisk = path.join(dir, 'uploads', item.stored);
  assert.ok(fs.existsSync(onDisk));
  assert.equal(fs.readFileSync(onDisk).toString(), 'hello media');
});

test('超过上限报 413 且不落盘', () => {
  const { m, dir } = mk(10);
  assert.throws(() => m.put({ name: 'big.bin', data: Buffer.alloc(11) }), (e) => e.status === 413);
  const up = path.join(dir, 'uploads');
  assert.ok(!fs.existsSync(up) || fs.readdirSync(up).filter(n => n.endsWith('.bin')).length === 0);
});

test('空内容报 400', () => {
  const { m } = mk();
  assert.throws(() => m.put({ name: 'x.txt', data: '' }), (e) => e.status === 400);
});

test('列表按时间倒序、删除同时删文件', () => {
  const { m, dir } = mk();
  const a = m.put({ name: 'a.png', data: Buffer.from('a') });
  const b = m.put({ name: 'b.png', data: Buffer.from('b') });
  assert.deepEqual(m.list().map(x => x.id), [b.id, a.id]);
  assert.equal(m.remove(a.id).ok, true);
  assert.ok(!fs.existsSync(path.join(dir, 'uploads', a.stored)));
  assert.deepEqual(m.list().map(x => x.id), [b.id]);
  assert.equal(m.remove('nope').ok, false);
});

test('文件名里的路径与特殊字符被清掉，不能写出上传目录', () => {
  const { m, dir } = mk();
  const item = m.put({ name: '../../etc/passwd', data: Buffer.from('x') });
  assert.ok(!item.stored.includes('/'));
  assert.ok(!item.stored.includes('..'));
  assert.ok(fs.existsSync(path.join(dir, 'uploads', item.stored)));
});

test('索引落盘，新实例能读到（进程重启不丢列表）', () => {
  const { m, dir } = mk();
  m.put({ name: 'keep.png', data: Buffer.from('k') });
  const m2 = createMedia({ dataDir: dir });
  assert.equal(m2.list().length, 1);
  assert.equal(m2.list()[0].name, 'keep.png');
});
