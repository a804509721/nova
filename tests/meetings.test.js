// #6 会议记录：转录落盘、纪要备料、权限
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMeetings, MAX_SEGMENT } = require('../apps/shell/src/meetings');

function mk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-meet-'));
  let t = 1_700_000_000_000;
  const now = () => t++;
  return { m: createMeetings({ dataDir: dir, now }), dir, _now: now };
}

test('建会 → 加片段 → 列表统计字符数', () => {
  const { m } = mk();
  const mt = m.create({ title: '周会' });
  m.addSegment(mt.id, { speaker: '张三', text: '先对一下进度' });
  m.addSegment(mt.id, { speaker: '李四', text: '接口周三能联调' });
  const list = m.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].segments, 2);
  assert.equal(list[0].chars, '先对一下进度'.length + '接口周三能联调'.length);
});

test('转录文本带时间戳与说话人，可直接当纪要备料', () => {
  const { m } = mk();
  const mt = m.create({ title: 'x' });
  m.addSegment(mt.id, { speaker: 'A', text: '开始' });
  const t = m.transcript(mt.id);
  assert.match(t.text, /^\['?|^\[\d{2}:\d{2}:\d{2}\] A: 开始$/m);
  assert.equal(t.segments, 1);
  assert.equal(m.transcript('nope'), null);
});

test('空片段被拒；超长片段截断到上限', () => {
  const { m } = mk();
  const mt = m.create({ title: 'x' });
  assert.throws(() => m.addSegment(mt.id, { text: '   ' }), /内容为空/);
  const long = m.addSegment(mt.id, { text: 'a'.repeat(MAX_SEGMENT + 100) });
  assert.equal(long.segments[0].text.length, MAX_SEGMENT);
});

test('不存在的会议：加片段报错，删除返回 ok:false', () => {
  const { m } = mk();
  assert.throws(() => m.addSegment('nope', { text: 'x' }), /会议不存在/);
  assert.equal(m.remove('nope').ok, false);
});

test('文件权限 0600，录音地址能挂上', () => {
  const { m, dir } = mk();
  const mt = m.create({ title: 'x' });
  m.attachAudio(mt.id, '/uploads/a.mp3');
  const f = path.join(dir, 'meetings', mt.id + '.json');
  // 同上：Windows 上 chmod 无效，只校验落盘
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  } else {
    assert.ok(fs.statSync(f).isFile(), '会议记录必须落成普通文件');
  }
  assert.equal(m.list()[0].hasAudio, true);
  assert.equal(m.get(mt.id).audioUrl, '/uploads/a.mp3');
});

test('重启后还能读到（落盘不是内存）', () => {
  const { m, dir } = mk();
  const mt = m.create({ title: '保留' });
  m.addSegment(mt.id, { text: '一句' });
  const m2 = createMeetings({ dataDir: dir });
  assert.equal(m2.list()[0].title, '保留');
  assert.equal(m2.get(mt.id).segments.length, 1);
});
