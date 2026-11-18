/* Webhook 入口：自带令牌，外部系统推一句进来就跑一轮
 *
 * 设计要点（也是这里的验收点）：
 *   1. 令牌独立于外壳 authToken —— 外部系统不该拿到主令牌（那等于交出重启/终端/文件接口）
 *   2. 错令牌 401，不落任何数据
 *   3. 对令牌：新建/复用会话，把消息落库并启动一轮 run，立即返回 convId（回复异步落会话）
 *   4. 空白 prompt 400
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHooks } = require('../apps/shell/src/hooks');

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-hooks-'));
  const convs = {};
  const appended = [];
  const started = [];
  let seq = 0;
  const store = {
    getConversation: (id) => convs[id] || null,
    createConversation: (title) => { const id = 'c' + (++seq); convs[id] = { id, title, messages: [] }; return convs[id]; },
    setConversationMeta: (id, patch) => { Object.assign(convs[id], patch); return true; },
    listConversations: () => Object.values(convs),
    appendMessage: (id, m) => { appended.push({ id, m }); if (convs[id]) convs[id].messages.push(m); },
  };
  const models = { findModel: (id) => (id === 'nova-kernel' ? { id: 'nova-kernel' } : null), listPublic: () => [{ id: 'x' }] };
  const agents = { startRun: (ws, cfg, prompt, convId) => { started.push({ ws, cfg, prompt, convId }); ws.send(JSON.stringify({ type: 'delta', text: 'ok', convId })); } };
  const hooks = createHooks({ config: { dataDir }, store, models, agents, log: () => {} });
  return { hooks, convs, appended, started, dataDir, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}

test('令牌：首次自动生成并落盘 0600，之后稳定', () => {
  const t = setup();
  try {
    const a = t.hooks.token();
    const b = t.hooks.token();
    assert.equal(a, b, '令牌要稳定');
    assert.match(a, /^[0-9a-f]{32}$/);
    const st = fs.statSync(t.hooks.file);
    // Windows 没有 Unix 权限位语义，chmod(0600) 是 no-op（实测拿到 0666）。
    // 严格 0600 断言只在 POSIX 上成立；Windows 侧靠内容格式 + 不公开暴露来保证。
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o777, 0o600, '配置里是密钥，权限必须 600');
    } else {
      assert.ok(st.isFile(), '配置必须落成普通文件');
    }
    assert.equal(t.hooks.checkToken(a), true);
    assert.equal(t.hooks.checkToken(''), false);
    assert.equal(t.hooks.checkToken('deadbeef'), false, '长度不同也不能过');
    assert.equal(t.hooks.checkToken(a + 'x'), false);
  } finally { t.cleanup(); }
});

test('投递：新建会话 + 落库 + 起一轮 run，立即返回 convId', () => {
  const t = setup();
  try {
    const r = t.hooks.deliver({ prompt: '  告警：磁盘 92%  ' });
    assert.equal(r.ok, true);
    assert.ok(r.convId, '要返回 convId');
    assert.equal(t.convs[r.convId].channel, 'webhook', '会话要标来源渠道');
    assert.equal(t.appended[0].m.content, '告警：磁盘 92%', '首尾空白要裁掉');
    assert.equal(t.appended[0].m.mode, 'webhook');
    assert.equal(t.started.length, 1, '要真的启动一轮');
    assert.equal(t.started[0].cfg.id, 'nova-kernel', '默认执行器');
  } finally { t.cleanup(); }
});

test('投递：指定已有会话；指定的会话不存在就报错，不偷偷新建', () => {
  const t = setup();
  try {
    const c = t.hooks.deliver({ prompt: '第一条' });
    const r2 = t.hooks.deliver({ prompt: '第二条', convId: c.convId });
    assert.equal(r2.ok, true);
    assert.equal(r2.convId, c.convId);
    assert.equal(Object.keys(t.convs).length, 1, '不该多建会话');
    const bad = t.hooks.deliver({ prompt: 'x', convId: '不存在' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /会话不存在/);
  } finally { t.cleanup(); }
});

test('投递：空 prompt 直接拒绝，不建会话不起 run', () => {
  const t = setup();
  try {
    for (const p of ['', '   ', null, undefined]) {
      const r = t.hooks.deliver({ prompt: p });
      assert.equal(r.ok, false);
      assert.match(r.error, /prompt/);
    }
    assert.equal(Object.keys(t.convs).length, 0);
    assert.equal(t.started.length, 0);
  } finally { t.cleanup(); }
});

/* ---------------- #8 签名校验 ---------------- */

const { computeSignature, verifySignature, SIGN_WINDOW_MS } = require('../apps/shell/src/hooks');

test('签名：正确签名 + 窗口内 → ok', () => {
  const secret = 'tok-123';
  const ts = 1_700_000_000_000;
  const body = '{"prompt":"部署完成"}';
  const sig = computeSignature(secret, ts, body);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.deepEqual(verifySignature({ secret, timestamp: ts, signature: sig, rawBody: body, now: ts + 1000 }), { ok: true });
});

test('签名：body 改一个字节就失败（防篡改）', () => {
  const secret = 'tok-123';
  const ts = Date.now();
  const sig = computeSignature(secret, ts, '{"prompt":"A"}');
  const r = verifySignature({ secret, timestamp: ts, signature: sig, rawBody: '{"prompt":"B"}', now: ts });
  assert.equal(r.ok, false);
  assert.match(r.error, /签名不匹配/);
});

test('签名：超 5 分钟窗口直接拒（防重放）', () => {
  const secret = 's';
  const ts = Date.now();
  const body = '{}';
  const sig = computeSignature(secret, ts, body);
  const r = verifySignature({ secret, timestamp: ts, signature: sig, rawBody: body, now: ts + SIGN_WINDOW_MS + 1 });
  assert.equal(r.ok, false);
  assert.match(r.error, /窗口/);
});

test('签名：缺头 / 错密钥都会拒', () => {
  const ts = Date.now();
  assert.equal(verifySignature({ secret: 's', timestamp: undefined, signature: 'x', rawBody: '{}', now: ts }).ok, false);
  const sig = computeSignature('right', ts, '{}');
  assert.equal(verifySignature({ secret: 'wrong', timestamp: ts, signature: sig, rawBody: '{}', now: ts }).ok, false);
});
