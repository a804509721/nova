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
