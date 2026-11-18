// 断线重连回归（2026-11-17 线上事故）。
// 症状：用户没点停止，发一条消息 1-3 秒就「用户主动停止」失败；刷新页面又正常。
// 根因四层叠加：
//   1. ws.on('close') 无条件 killProc() —— 断线（刷新/锁屏/心跳/反代超时）就杀任务
//   2. kill → handle.cancel() 无参
//   3. cancel 里 stopped = !(opts && opts.stopped === false) —— 无参默认 true
//   4. completion-gate 见 stopped 就写死「用户主动停止」
// 结果：任何断连都被记成用户停止，且真把任务杀了；刷新只是重开连接，任务早没了。
//
// 修复两层都钉住：
//   P0 断连不再杀任务；watchdog 超时显式 stopped:false（不再冒充用户停止）
//   P1 服务端按 conv 缓冲实时消息 + seq，重连补发，断线期间输出不丢
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'apps', 'shell', 'src');

/* ---------- P0：断连不杀任务（静态链路守卫） ---------- */

test('P0：ws-handler 的 close 回调不再调用 killProc', () => {
  const src = fs.readFileSync(path.join(SRC, 'ws-handler.js'), 'utf8');
  const m = src.match(/ws\.on\('close',\s*\(\)\s*=>\s*\{([\s\S]*?)\}\);/);
  assert.ok(m, '应能定位到 close 回调');
  assert.ok(!/killProc\s*\(/.test(m[1]), 'close 回调里绝不能再 killProc（断线≠用户停止）');
  // 显式 stop 分支仍要能杀，否则用户点停止失效
  assert.match(src, /msg\.type === 'stop'[\s\S]*?agents\.stopTask/, '显式 stop 必须仍然停止任务');
});

test('P0：watchdog 超时显式传 stopped:false，不冒充用户停止', () => {
  const src = fs.readFileSync(path.join(SRC, 'agent-service.js'), 'utf8');
  assert.match(src, /t\.cancel\(note,\s*\{\s*stopped:\s*false\s*\}\)/,
    '看门狗超时必须显式 stopped:false');
});

/* ---------- P1：断线缓冲 ---------- */

const replay = require(path.join(SRC, 'ws-replay'));

test('P1：record 盖单调 seq 与 epoch，原对象不被改写', () => {
  replay.reset();
  const a = { type: 'delta', text: '你', convId: 'c1' };
  const b = { type: 'delta', text: '好', convId: 'c1' };
  const ra = replay.record('c1', a);
  const rb = replay.record('c1', b);
  assert.equal(a.seq, undefined, 'record 不能改写调用方原对象');
  assert.equal(ra.seq, 1);
  assert.equal(rb.seq, 2);
  assert.equal(ra.epoch, rb.epoch);
  assert.ok(ra.epoch, 'epoch 必须有值');
});

test('P1：since 只补 seq 更大的增量', () => {
  replay.reset();
  replay.record('c2', { type: 'start', convId: 'c2' });
  replay.record('c2', { type: 'delta', text: 'A', convId: 'c2' });
  replay.record('c2', { type: 'delta', text: 'B', convId: 'c2' });
  const r = replay.since('c2', 1);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items.map(x => x.text), ['A', 'B']);
  assert.equal(r.latest, 3);
  assert.equal(r.truncated, false);
  assert.deepEqual(replay.since('c2', 3).items, [], '水位到最新时无补发');
});

test('P1：会话间缓冲隔离；未知会话返回空且 epoch 稳定', () => {
  replay.reset();
  replay.record('ca', { type: 'delta', text: 'a', convId: 'ca' });
  replay.record('cb', { type: 'delta', text: 'b', convId: 'cb' });
  assert.equal(replay.since('ca', 0).items[0].text, 'a');
  assert.equal(replay.since('cb', 0).items[0].text, 'b');
  const empty = replay.since('never', 0);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.epoch, replay.epoch(), '未知会话也要带 epoch，供前端判断代次');
});

test('P1：超过上限 FIFO 淘汰，置 truncated 让前端去拉历史', () => {
  replay.reset();
  const max = replay.MAX_PER_CONV;
  for (let i = 1; i <= max + 5; i++) replay.record('big', { type: 'delta', text: String(i), convId: 'big' });
  const r = replay.since('big', 0);
  assert.equal(r.items.length, max, '缓冲封顶');
  assert.equal(r.items[0].text, '6', '最旧的被挤掉');
  assert.equal(r.truncated, true, '有洞必须报 truncated');
});

test('P1：forget 清会话缓冲；record 无 convId 直接透传', () => {
  replay.reset();
  replay.record('gone', { type: 'delta', convId: 'gone' });
  replay.forget('gone');
  assert.deepEqual(replay.since('gone', 0).items, []);
  const obj = { type: 'pong' };
  assert.equal(replay.record(null, obj), obj, '无 convId 的对象原样返回');
});
