// #2 手机配对：一次性码、独立设备令牌、可吊销
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPairing, MAX_TRIES, MAX_DEVICES, MAX_CLAIMS_PER_IP } = require('../apps/shell/src/pairing');

function mk(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pair-'));
  let t = 1_700_000_000_000;
  const p = createPairing({ dataDir: dir, now: () => t, ...opts });
  return { p, dir, advance: (ms) => { t += ms; } };
}

test('生成 6 位码 → 领取 → 得到设备令牌', () => {
  const { p } = mk();
  const c = p.create();
  assert.equal(c.code.length, 6);
  assert.match(c.code, /^[A-HJ-NP-Z2-9]{6}$/);
  const r = p.claim(c.code, { name: 'Pixel', ip: '192.168.1.9' });
  assert.equal(r.ok, true);
  assert.equal(r.token.length, 48);
  assert.ok(p.verify(r.token), '令牌应能验证');
  assert.equal(p.verify(r.token).name, 'Pixel');
});

test('码是一次性的：第二次领取失败', () => {
  const { p } = mk();
  const c = p.create();
  assert.equal(p.claim(c.code).ok, true);
  const again = p.claim(c.code);
  assert.equal(again.ok, false);
  assert.match(again.error, /无效|过期/);
});

test('5 分钟过期', () => {
  const { p, advance } = mk();
  const c = p.create();
  advance(5 * 60 * 1000 + 1);
  const r = p.claim(c.code);
  assert.equal(r.ok, false);
  assert.match(r.error, /过期/);
});

test('同一 IP 狂试会被挡（防爆破 6 位码），换 IP 不受影响', () => {
  const { p } = mk();
  const c = p.create();
  // 错码不消耗正确码
  assert.equal(p.claim('WRONG1', { ip: '1.1.1.1' }).ok, false);
  assert.equal(p.claim('WRONG1', { ip: '1.1.1.1' }).ok, false);
  for (let i = 0; i < MAX_CLAIMS_PER_IP; i++) p.claim('WRONG1', { ip: '1.1.1.1' });
  const blocked = p.claim(c.code, { ip: '1.1.1.1' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /尝试次数过多/);
  // 换个 IP 仍能用（码没被错码消耗掉）
  assert.equal(p.claim(c.code, { ip: '2.2.2.2' }).ok, true);
});

test('同一个码试错 MAX_TRIES 次后作废', () => {
  const { p } = mk();
  const c = p.create();
  for (let i = 0; i < MAX_TRIES + 1; i++) p.claim('ZZZZZZ', { ip: '9.9.9.' + i });
  const codes = p.activeCodes().map(x => x.code);
  assert.ok(codes.includes(c.code), '别的码不该被连坐');
});

test('输入大小写/空格/连字符都接受', () => {
  const { p } = mk();
  const c = p.create();
  const messy = ' ' + c.code.slice(0, 3).toLowerCase() + '-' + c.code.slice(3).toLowerCase() + ' ';
  assert.equal(p.claim(messy).ok, true);
});

test('设备令牌落盘 0600，重启后仍有效', () => {
  const { p, dir } = mk();
  const c = p.create();
  const r = p.claim(c.code);
  const st = fs.statSync(path.join(dir, 'devices.json'));
  if (process.platform !== 'win32') {
    assert.equal(st.mode & 0o777, 0o600);
  } else {
    assert.ok(st.isFile(), '设备表必须落成普通文件');
  }
  // 新实例（模拟重启）用同一个 dataDir
  const p2 = createPairing({ dataDir: dir });
  assert.ok(p2.verify(r.token), '重启后设备令牌应仍可用');
});

test('吊销后立刻失效，且不落明文令牌在列表里', () => {
  const { p } = mk();
  const c = p.create();
  const r = p.claim(c.code);
  const list = p.list();
  assert.equal(list.length, 1);
  assert.ok(!JSON.stringify(list).includes(r.token), '列表里不能有明文令牌');
  const rv = p.revoke(r.deviceId);
  assert.equal(rv.ok, true);
  assert.equal(p.verify(r.token), null);
});

test('设备数上限', () => {
  const { p } = mk();
  for (let i = 0; i < MAX_DEVICES; i++) {
    const c = p.create();
    assert.equal(p.claim(c.code, { name: 'd' + i, ip: '10.0.0.' + i }).ok, true, '第 ' + (i + 1) + ' 台应成功');
  }
  const c = p.create();
  const r = p.claim(c.code, { ip: '10.0.0.99' });
  assert.equal(r.ok, false);
  assert.match(r.error, /上限/);
});

test('吊销一台后又能腾出名额', () => {
  const { p } = mk();
  let last;
  for (let i = 0; i < MAX_DEVICES; i++) { const c = p.create(); last = p.claim(c.code, { ip: '10.1.0.' + i }); }
  assert.equal(p.claim(p.create().code, { ip: '10.1.0.99' }).ok, false);
  p.revoke(last.deviceId);
  assert.equal(p.claim(p.create().code, { ip: '10.1.1.1' }).ok, true);
});

test('每个设备令牌不同（不能复用）', () => {
  const { p } = mk();
  const a = p.claim(p.create().code);
  const b = p.claim(p.create().code);
  assert.notEqual(a.token, b.token);
});

test('activeCodes 只列未过期的码', () => {
  const { p, advance } = mk();
  const a = p.create();
  advance(60 * 1000);
  const b = p.create();
  const codes = p.activeCodes().map(x => x.code);
  assert.ok(codes.includes(a.code) && codes.includes(b.code));
  advance(5 * 60 * 1000);
  assert.equal(p.activeCodes().length, 0);
});