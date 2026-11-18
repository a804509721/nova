/* 新增四个页面：接线契约 + 数据整形
 *
 * 背景（docs/gap-vs-hermes-openclaw.md）：后端 58 条 /api/*，其中 6 类从来没接到界面上。
 * 这里钉住第一批 4 个页面（用量 / 事件 / 执行器 / 渠道）的接线与整形规则，
 * 防止以后有人把视图从 switchView 里摘掉、或按错的返回形状解析（/api/executors 是裸数组）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('url');

const WEB = path.join(__dirname, '..', 'apps', 'shell', 'web');
const read = (p) => fs.readFileSync(path.join(WEB, p), 'utf8');

// 前端是浏览器 ESM，仓库是 CJS：拷成 .mjs 再 import（测的还是同一份源码）
const src = fs.readFileSync(path.join(WEB, 'js', 'views', 'page-data.js'), 'utf8');
const COPY = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pages-')), 'page-data.mjs');
fs.writeFileSync(COPY, src);
const pageData = () => import(pathToFileURL(COPY).href);

test('导航与视图容器都在（少了任何一个，页面就是死链）', () => {
  const html = read('index.html');
  for (const v of ['Usage', 'Events', 'Runtime', 'Channels']) {
    assert.match(html, new RegExp(`data-v="${v}"`), `导航缺 ${v}`);
    assert.match(html, new RegExp(`id="view${v}"`), `视图容器缺 ${v}`);
  }
  for (const box of ['usageList', 'eventList', 'runtimeList', 'channelList']) {
    assert.match(html, new RegExp(`id="${box}"`), `渲染容器缺 ${box}`);
  }
});

test('switchView 真的把四个页面接上了（含数据加载）', () => {
  const chat = read('js/views/chat.js');
  for (const [view, loader] of [['Usage', 'loadUsage'], ['Events', 'loadEvents'], ['Runtime', 'loadRuntime'], ['Channels', 'loadChannels']]) {
    assert.match(chat, new RegExp(`'${view}'`), `${view} 没进 VIEWS 列表`);
    assert.match(chat, new RegExp(`if\\(name==='${view}'\\)${loader}\\(\\)`), `${view} 没接 ${loader}`);
    assert.match(chat, new RegExp(`import \\{ ${loader} \\}`), `${loader} 没 import`);
  }
});

test('导航点击真的绑上了（漏绑 = 页加了但点不动，2026-11-18 现场就是这个）', () => {
  const main = read('js/main.js');
  for (const [id, view] of [['tabUsage', 'Usage'], ['tabEvents', 'Events'], ['tabRuntime', 'Runtime'], ['tabChannels', 'Channels']]) {
    assert.match(main, new RegExp(`_bindTab\\('${id}','${view}'\\)`), `${id} 没绑到 ${view}`);
  }
});

test('页面要用的接口在 api.js 里都封装了', () => {
  const api = read('js/api.js');
  for (const fn of ['usageSummary', 'gatewayUsage', 'events', 'executors', 'nodes', 'gatewayConfig', 'testChannel', 'conversations']) {
    assert.match(api, new RegExp(`\\b${fn}\\s*:`), `api.${fn} 缺失`);
  }
});

test('normalizeList：裸数组和包装对象都要吃得下（/api/executors 实际返回裸数组）', async () => {
  const { normalizeList } = await pageData();
  const arr = [{ id: 'nova-kernel', ok: true }, { id: 'hermes', ok: false }];
  assert.deepEqual(normalizeList(arr, 'executors'), arr, '裸数组原样返回');
  assert.deepEqual(normalizeList({ executors: arr }, 'executors'), arr);
  assert.deepEqual(normalizeList({ list: arr }, 'executors'), arr);
  assert.deepEqual(normalizeList(null, 'executors'), []);
  assert.deepEqual(normalizeList({}, 'executors'), []);
});

test('groupChannels：按渠道分会话数、取最后活动时间、统计在跑', async () => {
  const { groupChannels } = await pageData();
  // 前两条取自真实 /api/conversations 返回
  const convs = [
    { id: '50b86d564adf', channel: 'weixin', status: 'running', updatedAt: 1794971825616 },
    { id: 'f71ead7a224e', channel: 'weixin', status: 'failed', updatedAt: 1794966859585 },
    { id: '59447f14a186', channel: null, status: 'failed', updatedAt: 1794965078362 },
  ];
  const g = groupChannels(convs);
  assert.equal(g.weixin.n, 2);
  assert.equal(g.weixin.running, 1);
  assert.equal(g.weixin.last, 1794971825616);
  assert.equal(g.web.n, 1, '没有 channel 字段的按内置网页会话算');
  assert.deepEqual(groupChannels([]), {});
  assert.deepEqual(groupChannels(null), {});
});

test('barPercents：全 0 不除零，最大项 100%', async () => {
  const { barPercents } = await pageData();
  assert.deepEqual(barPercents([{ total: 0 }, { total: 0 }]), [1, 1], '全 0 时给 1% 而不是 NaN');
  const p = barPercents([{ total: 50 }, { total: 100 }]);
  assert.deepEqual(p, [50, 100]);
});

test('正文里的工具进度行：addToolCall 要落到 #msgs，且带脉冲样式', () => {
  const chat = read('js/views/chat.js');
  const css = read('css/v5.css');
  assert.match(chat, /msg toolprog/, 'addToolCall 要往正文插一行 toolprog');
  assert.match(chat, /_toolprog/, '要有 toolCallId → 行 的映射');
  assert.match(css, /#msgs \.toolprog/, '缺进度行样式');
  assert.match(css, /tp-pulse/, '缺呼吸灯动画（让人看出还在跑）');
});
