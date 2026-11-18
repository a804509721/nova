/* 重启续跑 + 微信在途台账：两个「重启后没动静」的真故障
 *
 * 事故 A（2026-11-18 10:56）：重启后什么都不回。
 *   交接文件停在 phase='resumed' 之后没人清理，下一次重启读到它就把 resumeAttempt
 *   记成 1，reportRestartDone 见 attempt>=1 直接不排队续跑。
 *   用户看到的是「✅ 工作台已重启完成」+ 一片安静。
 *
 * 事故 B（同日 10:56 同一次）：微信那头连一句"被打断了"的提示都没有。
 *   之前的补偿靠会话 status==='running' 判断，而重启后那条会话被记成 failed/done，
 *   按 status 扫根本扫不到。改成在途台账：run 开始记账，回复发出销账。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isResumeContinuing } = require('../apps/shell/src/restart-resume');

/* ---------------- 事故 A：续跑判定 ---------------- */

test('续跑判定：用户之后又发了新消息，必须照常续跑', () => {
  const prev = { phase: 'resumed', resumePrompt: '详细介绍你自己', resumeAttempt: 0 };
  // 用户后来说了「重启」→ 最后一条 user 消息不是续跑包装 → 不算续跑轮
  assert.equal(isResumeContinuing(prev, '重启'), false);
  assert.equal(isResumeContinuing(prev, '我试试好了没'), false);
});

test('续跑判定：当前这轮本身就是续跑轮 → 不再续（防死循环）', () => {
  const prev = { phase: 'resumed', resumePrompt: '详细介绍你自己', resumeAttempt: 0 };
  const wrap = '⟳ 工作台重启，继续把话说完。\n\n原始任务：\n详细介绍你自己';
  assert.equal(isResumeContinuing(prev, wrap), true, '包装文本以旧 prompt 结尾，就是续跑轮');
  assert.equal(isResumeContinuing(prev, '详细介绍你自己'), true, '原样重新喂一次也算');
});

test('续跑判定：phase 没到 resumed / 没有 prompt 一律不算', () => {
  assert.equal(isResumeContinuing({ phase: 'pending', resumePrompt: 'x' }, 'x'), false);
  assert.equal(isResumeContinuing({ phase: 'resume_queued', resumePrompt: 'x' }, 'x'), false);
  assert.equal(isResumeContinuing({ phase: 'resumed', resumePrompt: '' }, 'x'), false);
  assert.equal(isResumeContinuing(null, 'x'), false);
});

/* ---------------- 事故 B：微信在途台账 ---------------- */

const PEER = 'peer-abc@im.wechat';

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-wx-'));
  fs.mkdirSync(path.join(dataDir, 'channels'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'channels', 'weixin.json'), JSON.stringify({
    account_id: 'bot@im.bot', token: 't', base_url: 'http://stub.local', user_id: PEER,
  }));
  fs.writeFileSync(path.join(dataDir, 'channels', 'weixin-sessions.json'), JSON.stringify({ [PEER]: 'conv-wx' }));

  const sent = [];
  const store = {
    getConversation: (id) => ({ id, status: 'failed' }), // 关键：状态是 failed，不是 running
    setConversationStatus: () => {},
    createConversation: () => ({ id: 'conv-new' }),
  };
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    if (String(url).includes('getupdates')) return { ok: true, text: async () => '{}' };
    if (body && body.msg && body.msg.item_list) sent.push(body.msg.item_list[0].text_item.text);
    return { ok: true, text: async () => '{"message_id":1}' };
  };
  const ch = require('../apps/shell/src/channels/weixin')({
    config: { dataDir }, store,
    models: { findModel: () => null }, agents: { startRun: () => {} }, log: () => {},
  });
  return {
    ch, sent, dataDir,
    inflightFile: path.join(dataDir, 'channels', 'weixin-inflight.json'),
    cleanup() { global.fetch = origFetch; fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}

test('微信在途台账：残留的收到过提示（不再依赖会话 status）', async () => {
  const t = setup();
  try {
    // 假装上次进程被杀时这条消息还在途
    fs.writeFileSync(t.inflightFile, JSON.stringify({ [PEER]: { convId: 'conv-wx', at: Date.now(), prompt: '详细介绍你自己' } }));
    assert.equal(t.ch.start(), true);
    await new Promise((r) => setTimeout(r, 120));
    t.ch.stop();

    assert.equal(t.sent.length, 1, '补一句提示');
    assert.match(t.sent[0], /重启打断/);
    assert.equal(fs.existsSync(t.inflightFile), false, '提示发出后台账要销掉，免得每次启动都重复提醒');
  } finally { t.cleanup(); }
});

test('微信在途台账：没有残留就一条都不发', async () => {
  const t = setup();
  try {
    assert.equal(t.ch.start(), true);
    await new Promise((r) => setTimeout(r, 120));
    t.ch.stop();
    assert.equal(t.sent.length, 0);
  } finally { t.cleanup(); }
});
