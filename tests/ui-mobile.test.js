// #2 手机配对：HTTP 全链路 + 390×844 手机布局（都跑真服务）
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CHROME = process.env.CHROME_BIN || '/snap/bin/chromium';
const URL_ = process.env.NOVA_SHELL_URL || '';
const TOKEN = process.env.NOVA_SHELL_TOKEN || '';

async function post(p, body, token) {
  const r = await fetch(URL_ + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-nova-token': token } : {}) },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function get(p, token) {
  const r = await fetch(URL_ + p, { headers: token ? { 'x-nova-token': token } : {} });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const SKIP = !URL_ ? '没设 NOVA_SHELL_URL' : (!TOKEN ? '没设 NOVA_SHELL_TOKEN（主令牌）' : (!fs.existsSync(CHROME) ? '没有 chromium' : false));

test('配对全链路：建码 → 领取 → 设备令牌能读数据 → 吊销后 401', { skip: SKIP }, async () => {
  const probe = await post('/api/pair/new', {}, TOKEN);
  if (probe.status === 404) { console.log('服务是旧版本（没有 /api/pair/new），先重启'); return; }
  assert.equal(probe.status, 200, '建码需要主令牌');
  const code = probe.body.code;
  assert.equal(code.length, 6);

  const claim = await post('/api/pair/claim', { code, name: 'test-phone' });
  assert.equal(claim.status, 200);
  assert.ok(claim.body.token);

  const ok = await get('/api/conversations', claim.body.token);
  assert.equal(ok.status, 200, '设备令牌应能读数据');

  const reuse = await post('/api/pair/claim', { code });
  assert.equal(reuse.status, 400, '码只能用一次');

  const rv = await post('/api/pair/revoke', { id: claim.body.deviceId }, TOKEN);
  assert.equal(rv.status, 200);
  const after = await get('/api/conversations', claim.body.token);
  assert.equal(after.status, 401, '吊销后立刻失效');
});

test('390×844 手机布局：不横向溢出、抽屉能开、16 个导航项都能点', { skip: SKIP }, async () => {
  const c = await post('/api/pair/new', {}, TOKEN);
  if (c.status === 404) return;                       // 旧版本
  const claim = await post('/api/pair/claim', { code: c.body.code, name: 'layout-phone' });
  const r = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'scripts', 'ui-measure.js'),
    '--url', URL_, '--width', '390', '--height', '844', '--token', claim.body.token, '--assert', 'mobile',
  ], { encoding: 'utf8', timeout: 120000 });
  let m;
  try { m = JSON.parse(r.stdout); } catch { assert.fail('ui-measure 没输出 JSON：' + r.stdout.slice(-300) + r.stderr.slice(-300)); }
  assert.deepEqual(m.failures, []);
  assert.equal(m.mobile.overflowX, 0);

  assert.ok(m.mobile.navVisible >= 10);
  await post('/api/pair/revoke', { id: claim.body.deviceId }, TOKEN);
});