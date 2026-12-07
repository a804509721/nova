'use strict';
// 聊天渲染「实时 == 刷新后」回归（2026-12-07）
//
// 用户反馈：聊天样式奇怪、不统一，同一段话实时输出时和刷新页面后长得不一样。
// 查下来是三处各自独立的问题，本文件把它们钉死：
//   1. .md-tail / .md-done / .runfail 三个类只定义在 css/legacy/*，而 index.html
//      根本没引 legacy 层 → 流式尾巴换行被折叠、失败条裸奔。
//   2. paintStream 直接 el.innerHTML=html，renderMarkdown 却多套一层 div wrap →
//      `.at > :first-child/:last-child` 命中的节点不同，间距不一致。
//   3. decorateRunDone 的 chips / 候选记忆卡只在实时追加，usage、memoryCandidates
//      从未落进消息表 → 刷新后整块消失；「完成 (Ns)」标记两边文案还不一样。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const chat = read('apps/shell/web/js/views/chat.js');
const ws = read('apps/shell/web/js/ws.js');
const conv = read('apps/shell/web/js/views/conv.js');
const html = read('apps/shell/web/index.html');
const css = read('apps/shell/web/css/nx-components.css');

test('活跃样式层定义了流式尾巴、收尾标记与失败条', () => {
  for (const cls of ['.md-tail', '.md-done', '.runfail']) {
    assert.ok(css.includes(cls), `nx-components.css 缺少 ${cls}（只写在 legacy 里等于没写）`);
  }
  // white-space:pre-wrap 是 .md-tail 存在的意义：没有它，流式尾巴的换行会折叠，
  // 实时看着挤成一团，刷新后整段渲染又恢复正常。
  const tailRule = css.match(/\.at \.md-tail \{[\s\S]*?\}/);
  assert.ok(tailRule, '.at .md-tail 规则必须存在');
  assert.match(tailRule[0], /white-space:\s*pre-wrap/, '.md-tail 必须保留换行');

  // index.html 必须真的引入活跃层（防止样式写进了没被加载的文件）
  assert.match(html, /css\/nx-components\.css/, 'index.html 没引入 nx-components.css');
});

test('流式与整段渲染产出同一层 DOM，不再有一层 wrap 分叉', () => {
  // paintStream 直接写 el.innerHTML
  assert.match(chat, /function paintStream\(el\)\{[\s\S]*?el\.innerHTML = html;/, 'paintStream 应直接写 el');
  // renderMarkdown 也必须直接写 el，且不再创建/追加 wrap
  const render = chat.match(/export function renderMarkdown\(el, srcOpt\)\{([\s\S]*?)\n\}/);
  assert.ok(render, '找不到 renderMarkdown');
  assert.match(render[1], /el\.innerHTML = html;/, 'renderMarkdown 应直接写 el');
  assert.doesNotMatch(render[1], /createElement\("div"\)[\s\S]*?innerHTML = html/, 'renderMarkdown 不应再套 wrap');
  assert.doesNotMatch(render[1], /el\.appendChild\(wrap\)/, 'renderMarkdown 不应再 appendChild(wrap)');
});

test('「完成」标记在实时与历史回放是同一个文案', () => {
  // addAsst 是历史回放路径，endRun 是实时路径；两者格式必须一致。
  // addAsst（历史）用字符串拼接，endRun（实时）用模板串，写法不同但输出必须同款。
  const histLine = chat.split('\n').find(l => l.includes("'─ 完成 ('+meta.elapsed"));
  assert.ok(histLine, '历史回放 addAsst 的完成标记写法变了');
  assert.match(histLine, /s,'\+\(meta\.rc===0\?'成功':'失败'\)/, '历史标记须带「,成功/失败」');
  const liveLine = chat.split('\n').find(l => l.includes('const tail=`\\n─ 完成 (${m.elapsed}'));
  assert.ok(liveLine, '实时 endRun 的完成标记写法变了');
  assert.match(liveLine, /s,\$\{\(m\.mode==='agent'&&m\.rc!==0\)\?'失败':'成功'\}/, '实时标记须带「,成功/失败」');
  assert.doesNotMatch(chat, /'，失败'/, '旧的中文逗号格式「(12s，失败)」不该再出现');
});

test('不再追加刷新后必然消失的实时专属装饰', () => {
  assert.doesNotMatch(chat, /function decorateRunDone/, '实时专属 chips / 候选卡函数应移除');
  assert.doesNotMatch(chat, /decorateRunDone\(m\)/, 'endRun 不应再调用实时专属装饰');
  // 成本与候选记忆去持久页看，不能靠 done 事件里的临时字段
  assert.match(chat, /成本和候选记忆去「用量」「记忆」页看/, '应说明数据来源');
});

test('群聊 agent_done 的完成标记同步进源码，切回会话不被冲掉', () => {
  assert.match(ws, /appendStreamSource\(/, 'ws.js 需要引入并调用 appendStreamSource');
  assert.match(ws, /appendStreamSource\(b\.at, tail\)/, 'agent_done 要把尾巴写回 WeakMap');
  assert.match(ws, /renderMarkdown\(b\.at, \(b\.buf\|\|''\)\+tail\)/, 'agent_done 要按源码整段重绘');
  assert.doesNotMatch(ws, /b\.at\.textContent\+=\(b\.buf\?/, '不应再直接改 textContent');
});

test('历史回放仍走共用渲染函数，失败条与实时同一副外观', () => {
  assert.match(conv, /renderMarkdown\(at\)/, '历史回放必须做 markdown 渲染');
  assert.match(conv, /renderRunFail\(\{[\s\S]*?retry:\s*false/, '历史失败条 retry:false');
  assert.match(chat, /export function renderRunFail/, '实时与历史共用失败条渲染函数');
});
