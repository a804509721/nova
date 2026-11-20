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

test('导航点击真的绑上了（改成容器委托后，用 data-v 全覆盖来验）', () => {
  const html = read('index.html');
  const main = read('js/main.js');
  const chat = read('js/views/chat.js');

  // 1) 委托在：一次监听 + closest('.tabitem[data-v]')
  assert.match(main, /querySelector\(\'\.cp-nav\'\)/, '没找到 .cp-nav 容器');
  assert.match(main, /\.addEventListener\('click'/, 'nav 上没有 click 委托');
  assert.match(main, /closest\(\'\.tabitem\[data-v\]\'\)/, '没按 data-v 取视图名');

  // 2) index.html 里每个 data-v 都必须在 switchView 有分支，否则就是「点了没反应」
  const views = [...html.matchAll(/data-v="([A-Za-z]+)"/g)].map(m => m[1]);
  assert.ok(views.length >= 13, '导航项只有 ' + views.length + ' 个');
  for (const v of views) {
    assert.match(chat, new RegExp(`['"]${v}['"]`), `data-v="${v}" 在 switchView 里没有分支`);
  }

  // 3) 需要额外初始化的视图要登记，新增页面不能再靠逐个 id 绑定
  for (const v of ['Skills', 'Mcp', 'Library', 'Memory']) {
    assert.match(main, new RegExp(`\\b${v}:`), `${v} 没登记初始化函数`);
  }
  assert.ok(!/_bindTab\(/.test(main), '旧的逐个 _bindTab 绑定应该已经删掉');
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

test('工具调用折成一行，明细进右侧面板（不回铺正文）', () => {
  const chat = read('js/views/chat.js');

  // 这条测试原本断言正文里插 `msg toolprog` 进度行。dev 之后改了这个设计：
  // 一次工具调用会先后收到 running / done 两个事件，逐条铺正文就是**同一条命令
  // 出现两遍**（注释见 chat.js addToolCall）。现在改成 toolFoldAdd() 折一行，
  // 明细只在右侧 run 面板。CSS 里的 .toolprog 随之成了死样式。
  //
  // 所以断言要跟着设计走，而不是给已删除的功能守灵：
  //   正：addToolCall 走 dockToolCall（右侧面板）+ toolFoldAdd（正文折叠头）
  //   反：不要在正文里逐条铺
  assert.match(chat, /dockToolCall\s*\(/, '工具明细要进右侧运行面板');
  assert.match(chat, /toolFoldAdd\s*\(/, '正文应保留一行折叠头（右栏收起时仍看得出在干活）');

  // 失败是唯一必须进正文的：断言这个例外还在
  assert.match(chat, /status\s*===\s*'error'|isError/, '失败的工具调用仍要在正文可见');

  // 回铺禁令：正文里不该再出现逐条的 toolprog 行
  assert.ok(!/msg\s+toolprog/.test(chat),
    'addToolCall 不该再往正文铺 toolprog —— 同一条命令会出现两遍');
});
