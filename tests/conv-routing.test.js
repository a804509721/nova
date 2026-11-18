/* 会话归属回归测试：node --test tests/conv-routing.test.js
 *
 * 真实故障：网页里看着 A 会话，微信里发一句 →
 *   1) 前端 ws.js 在 `start` 里无条件 state.currentConv = m.convId，
 *      当前对话被切成「微信 · xxx」，微信那条回复直接流进眼前的对话；
 *   2) 刷新页面时 list[0] 就是刚更新的微信会话，一开门又被扔进微信对话。
 * 这里钉住判定规则本身（纯函数）和 store 暴露的 channel 字段。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const WEB = path.join(__dirname, '..', 'apps', 'shell', 'web', 'js');
// 前端是浏览器 ES module，仓库是 CJS（package.json 没写 type:module）：
// 直接 import .js 会被当成 CJS 解析而报 "Unexpected token 'export'"。
// 原样拷一份 .mjs 到临时目录再 import，测的还是同一段源码。
const COPY = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nova-route-src-')), 'conv-route.mjs');
fs.writeFileSync(COPY, fs.readFileSync(path.join(WEB, 'conv-route.js'), 'utf8'));

async function route() { return import(pathToFileURL(COPY).href); }

test('外来 run：别的会话在跑，不接管当前对话', async () => {
  const { isForeignRun } = await route();
  // 网页会话 A 正开着，收到会话 B 的 start
  assert.equal(isForeignRun({ type: 'start', convId: 'B' }, 'A'), true);
  // 自己这条会话的 start
  assert.equal(isForeignRun({ type: 'start', convId: 'A' }, 'A'), false);
  // 首轮：还没有打开的会话，认领它
  assert.equal(isForeignRun({ type: 'start', convId: 'A' }, null), false);
  // 没有 convId 的连接级消息不算外来
  assert.equal(isForeignRun({ type: 'pong' }, 'A'), false);
  // 前后空白/数字型 id 也要按字符串比
  assert.equal(isForeignRun({ type: 'start', convId: 123 }, '123'), false);
});

test('渠道会话：微信发起的 run 永远不算网页当前对话', async () => {
  const { isForeignRun } = await route();
  // 关键回归：网页刚打开、currentConv 还是 null，微信那边来消息 —— 不能认领
  assert.equal(isForeignRun({ type: 'start', convId: 'wx1', channel: 'weixin' }, null), true);
  assert.equal(isForeignRun({ type: 'start', convId: 'wx1', channel: 'weixin' }, 'A'), true);
  // 用户主动点开微信会话在看：这时它是"自己的"，可以流式显示
  assert.equal(isForeignRun({ type: 'start', convId: 'wx1', channel: 'weixin' }, 'wx1'), false);
  // done 同理：微信那边收尾不能把网页这轮 endRun 掉
  assert.equal(isForeignRun({ type: 'done', convId: 'wx1', channel: 'weixin' }, 'A'), true);
});

test('首屏会话：不被更新最频繁的微信会话顶掉', async () => {
  const { pickInitialConv } = await route();
  const list = [
    { id: 'wx1', channel: 'weixin', updatedAt: 300 },   // 微信刚回复过，排第一
    { id: 'web1', updatedAt: 200 },
    { id: 'web2', updatedAt: 100 },
  ];
  assert.equal(pickInitialConv(list, ''), 'web1', '没有记忆时应选最近的网页会话');
  assert.equal(pickInitialConv(list, 'web2'), 'web2', '有记忆时应回到上次打开的会话');
  assert.equal(pickInitialConv(list, 'gone'), 'web1', '记忆里的会话已被删除，退回网页会话');
  assert.equal(pickInitialConv(list, 'wx1'), 'web1',
    '记忆里是渠道会话（微信）时不自动恢复：否则一刷新就停在旧副本上，计划卡片看起来「不动」');
  assert.equal(pickInitialConv([{ id: 'wx1', channel: 'weixin' }], ''), 'wx1', '只有渠道会话时也不能空着');
  assert.equal(pickInitialConv([], ''), null);
  assert.equal(pickInitialConv(null, 'x'), null);
});

test('前端接线：start / 编排 start / done 都过 isForeignRun，首屏不再直接取 list[0]', () => {
  // 注释里就写着这行旧代码（说明故障原因），比对前先剥掉注释，只认真正执行的代码。
  // 注意：ws.js 在 Windows 上是 CRLF，JS 正则的 `.` 不匹配 \r，
  // 所以必须先把换行统一成 \n，并用 [^\r\n]* 而不是 .* —— 否则注释剥不干净，
  // 注释里那句「之前这里无条件 state.currentConv=m.convId」会被当成真代码命中（假红）。
  const strip = (s) => s.replace(/\r\n?/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/[^\r\n]*/g, ''))
    .join('\n');
  const ws = strip(fs.readFileSync(path.join(WEB, 'ws.js'), 'utf8'));
  const conv = strip(fs.readFileSync(path.join(WEB, 'views', 'conv.js'), 'utf8'));

  assert.ok((ws.match(/isForeignRun\(m,\s*state\.currentConv\)/g) || []).length >= 3,
    'start / orchestrate start / done 三处都要挡外来会话');

  const startBlock = ws.slice(ws.indexOf("m.type==='start'"), ws.indexOf("m.type==='start'") + 1500);
  const gIdx = startBlock.indexOf('isForeignRun');
  const aIdx = startBlock.indexOf('state.currentConv=m.convId');
  assert.ok(gIdx > -1 && aIdx > -1, 'start 分支里应能看到守卫和 convId 认领两处代码');
  assert.ok(gIdx < aIdx,
    '守卫必须排在 state.currentConv=m.convId 之前，否则又被接管了');

  const doneBlock = ws.slice(ws.indexOf("m.type==='done'"), ws.indexOf("m.type==='done'") + 800);
  assert.ok(doneBlock.indexOf('isForeignRun') > -1 && doneBlock.indexOf('isForeignRun') < doneBlock.indexOf('endRun('),
    'done 必须先判归属再 endRun，否则别的会话收尾会把你眼前这轮掐掉');

  assert.match(conv, /pickInitialConv\(list,saved\)/, '首屏选会话要走 pickInitialConv');
  assert.doesNotMatch(conv, /list\[0\]\.id\)?\)?;?\s*\n?\s*\}catch/, 'loadLastConv 不许再直接 openConv(list[0].id)');
  assert.match(conv, /localStorage\.setItem\('nova_last_conv'/, 'openConv 要记住本次打开的会话');
});

test('store 列表带 channel，前端才分得清网页会话和渠道会话', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-route-'));
  const prev = process.env.NOVA_DATA_DIR;
  process.env.NOVA_DATA_DIR = tmp;
  delete require.cache[require.resolve('../apps/shell/store.js')];
  const store = require('../apps/shell/store.js');
  try {
    const c = store.createConversation('微信 · 测试');
    store.setConversationMeta(c.id, { channel: 'weixin', channelPeer: 'peer@x' });
    const web = store.createConversation('普通会话');
    const list = store.listConversations();
    assert.equal(list.find((x) => x.id === c.id).channel, 'weixin');
    assert.equal(list.find((x) => x.id === web.id).channel, null);
  } finally {
    if (prev === undefined) delete process.env.NOVA_DATA_DIR; else process.env.NOVA_DATA_DIR = prev;
    delete require.cache[require.resolve('../apps/shell/store.js')];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
