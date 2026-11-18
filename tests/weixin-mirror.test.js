/* 重启后「微信那头一片安静」的三处补丁
 *
 * 现场（2026-11-18 11:34 那次重启后）：陛下只在微信里聊，发「重启」→ 工作台重启 →
 * 网页里报备了、续跑也跑了，但微信那头没有任何消息。原因是三件事都只发生在前端：
 *   1) 续跑要等浏览器重连后发 {type:'running'} 才触发 —— 没人开网页就永远不续
 *   2) 重启报备只走 store + broadcast，渠道收不到
 *   3) 续跑的正文走广播，微信通道拿不到
 * 这里钉住 (2)(3)：notifyPeer 直接发报备，mirrorConv + onBroadcast 把这一轮的正文镜像回去。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PEER = 'peer-abc@im.wechat';
const CONV = 'conv-wx';

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-wx-mirror-'));
  fs.mkdirSync(path.join(dataDir, 'channels'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'channels', 'weixin.json'), JSON.stringify({
    account_id: 'bot@im.bot', token: 't', base_url: 'http://stub.local', user_id: PEER,
  }));
  fs.writeFileSync(path.join(dataDir, 'channels', 'weixin-sessions.json'), JSON.stringify({ [PEER]: CONV }));

  const sent = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    if (String(url).includes('getupdates')) return { ok: true, text: async () => '{}' };
    if (body && body.msg && body.msg.item_list) sent.push(body.msg.item_list[0].text_item.text);
    return { ok: true, text: async () => '{"message_id":1}' };
  };
  const ch = require('../apps/shell/src/channels/weixin')({
    config: { dataDir }, store: { getConversation: () => ({ id: CONV, status: 'done' }) },
    models: { findModel: () => null }, agents: { startRun() {} }, log: () => {},
  });
  ch.start();
  return {
    ch, sent, dataDir,
    cleanup() { ch.stop(); global.fetch = origFetch; fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}

test('notifyPeer：报备直接发到这个会话的微信', async () => {
  const t = setup();
  try {
    assert.equal(t.ch.notifyPeer(CONV, '✅ 工作台已重启完成，配置已生效。'), true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0], /重启完成/);
  } finally { t.cleanup(); }
});

test('notifyPeer：会话没绑定微信时不发、也不报错', async () => {
  const t = setup();
  try {
    assert.equal(t.ch.notifyPeer('conv-unknown', 'x'), false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(t.sent.length, 0);
  } finally { t.cleanup(); }
});

test('mirror：收满 delta 后在 done 时整段推回微信，且只用一次', async () => {
  const t = setup();
  try {
    t.ch.mirrorConv(CONV);
    t.ch.onBroadcast({ type: 'delta', convId: CONV, text: '重启完成，' });
    t.ch.onBroadcast({ type: 'delta', convId: CONV, text: '结论如下…' });
    assert.equal(t.sent.length, 0, '没 done 之前不能发');
    t.ch.onBroadcast({ type: 'done', convId: CONV });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0], '重启完成，结论如下…');

    // 用过即销：再来的 done 不该再发
    t.ch.onBroadcast({ type: 'done', convId: CONV });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(t.sent.length, 1, '一次性标记，用完删除');
  } finally { t.cleanup(); }
});

test('mirror：没被标注的会话，广播一律不理（别的标签页/别的渠道在跑）', async () => {
  const t = setup();
  try {
    t.ch.onBroadcast({ type: 'delta', convId: 'other-conv', text: '不该出现' });
    t.ch.onBroadcast({ type: 'done', convId: 'other-conv' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(t.sent.length, 0);
  } finally { t.cleanup(); }
});

test('mirror：过期的标注要作废，不能把十分钟后的某轮误推过去', async () => {
  const t = setup();
  try {
    t.ch.mirrorConv(CONV, -1); // 已经过期
    t.ch.onBroadcast({ type: 'delta', convId: CONV, text: '迟到' });
    t.ch.onBroadcast({ type: 'done', convId: CONV });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(t.sent.length, 0);
  } finally { t.cleanup(); }
});

/* ---------------- 微信里问用量 / 命中率 ---------------- */

test('formatUsageOverview：有数据时给出调用数、命中率、成本', () => {
  const { formatUsageOverview } = require('../apps/shell/src/channels/weixin');
  const text = formatUsageOverview({
    usage: { calls: 102, inTokens: 186_200_000, outTokens: 585_000, cachedTokens: 41_000_000, cost: 1.1, latencyMs: 6_400_000 },
  });
  assert.match(text, /调用 102 次/);
  assert.match(text, /输入 186\.20M/);
  assert.match(text, /缓存命中 41\.00M（22%）/);
  assert.match(text, /成本 1\.10/);
  assert.match(text, /平均 63s\/次/);
});

test('formatUsageOverview：近期只算报了命中的调用，避免被老记录稀释', () => {
  const { formatUsageOverview } = require('../apps/shell/src/channels/weixin');
  const text = formatUsageOverview(
    { usage: { calls: 108, inTokens: 215_640_000, outTokens: 613_000, cachedTokens: 5_603_200, cost: 9.08, latencyMs: 9_800_000 } },
    { in: 5_665_773, cached: 5_603_200 },
  );
  assert.match(text, /近 24h：输入 5\.67M · 命中 5\.60M（99%）/);
});

test('formatUsageOverview：没数据时给人话，不甩 0', () => {
  const { formatUsageOverview } = require('../apps/shell/src/channels/weixin');
  assert.match(formatUsageOverview({ usage: { calls: 0 } }), /还没有用量记录/);
  assert.match(formatUsageOverview(null), /还没有用量记录/);
});

test('微信发「用量」：直接回概览，不起 run、不烧 token', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-wx-usage-'));
  fs.mkdirSync(path.join(dataDir, 'channels'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'channels', 'weixin.json'), JSON.stringify({
    account_id: 'bot@im.bot', token: 't', base_url: 'http://stub.local', user_id: PEER,
  }));
  const sent = [];
  let runs = 0;
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    if (String(url).includes('getupdates')) return { ok: true, text: async () => JSON.stringify({
      msgs: [{ msg_id: 'm1', from_user_id: PEER, create_time: Date.now() / 1000,
        context_token: 'ctx', item_list: [{ type: 1, text_item: { text: '用量' } }] }],
    }) };
    if (body && body.msg && body.msg.item_list) sent.push(body.msg.item_list[0].text_item.text);
    return { ok: true, text: async () => '{"message_id":1}' };
  };
  const ch = require('../apps/shell/src/channels/weixin')({
    config: { dataDir }, store: { getConversation: () => null },
    storeV2: { eventBus: { getUsageSummary: () => ({ totals: { calls: 3, in: 1000, out: 10, cached: 800, cost: 0.01, avgLatencyMs: 1000 } }) } },
    models: { findModel: () => ({ id: 'nova-kernel' }), listPublic: () => [{ id: 'x' }] },
    agents: { startRun: () => { runs++; } }, log: () => {},
  });
  try {
    ch.start();
    await new Promise((r) => setTimeout(r, 400));
    ch.stop();
    assert.equal(runs, 0, '问用量不该起 run');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /缓存命中 800（80%）/);
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/* ---------------- 每轮回复末尾的缓存命中一行 ---------------- */

test('formatRunStats：给出命中率与输入规模', () => {
  const { formatRunStats } = require('../apps/shell/src/channels/weixin');
  const line = formatRunStats({ inTokens: 1_200_000, cachedTokens: 1_020_000, cost: 0.0123 });
  assert.match(line, /缓存 85%/);
  assert.match(line, /输入 1\.20M/);
  assert.match(line, /命中 1\.02M/);
  assert.match(line, /成本 0\.012/);
});

test('formatRunStats：没有用量就返回空串（不塞垃圾）', () => {
  const { formatRunStats } = require('../apps/shell/src/channels/weixin');
  assert.equal(formatRunStats(null), '');
  assert.equal(formatRunStats({}), '');
  assert.equal(formatRunStats({ inTokens: 0 }), '');
});

test('formatRunStats：兼容 in/cached 别名', () => {
  const { formatRunStats } = require('../apps/shell/src/channels/weixin');
  assert.match(formatRunStats({ in: 1000, cached: 900 }), /缓存 90%/);
});
