#!/usr/bin/env node
'use strict';
/**
 * 前端行为自检（真浏览器 + 真 DOM）
 *
 * 为什么要有这个脚本：
 *   "流式 markdown 增量渲染"和"运行日志折叠"这两个功能，我手工搭过 4 轮一次性
 *   harness 去验证，其中 3 轮是**假失败**，全是环境问题不是代码问题：
 *     1) 手写骨架里 #msgs 没有宽度约束   -> 误判"长命令没被截断"
 *     2) headless 没后端，WS 一断就 onclose -> endRun 提前定稿气泡
 *        -> 误判"半截围栏没挂 .md-tail"
 *     3) 测试数据里的命令行太短，压根没溢出 -> 误判"没截断"
 *   把这些坑固化进脚本：
 *     . 自带静态服务器（模块 import 在 file:// 下会被 CORS 拦）
 *     . #msgs 显式设成真实消息列宽度，截断断言才有意义
 *     . 只 import 需要的模块，绝不触发 ws 的连接/断线路径
 *     . 缺浏览器时"跳过"而不是"失败"
 *     . 页面没产出时把浏览器 stderr 打出来，别让人对着空白猜
 *
 * 用法：node scripts/check-web-ui.js
 *       CHROME_BIN=/path/to/chrome  指定浏览器
 *       KEEP_HARNESS=1              保留生成的 harness 现场
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const WEB = path.join(__dirname, '..', 'apps', 'shell', 'web');
const HARNESS_PATH = path.join(WEB, '_uiprobe.html');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function findChrome() {
  const list = [process.env.CHROME_BIN, 'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome'];
  for (let i = 0; i < list.length; i++) {
    const bin = list[i];
    if (!bin) continue;
    const r = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (r.status === 0) return bin;
  }
  return null;
}

function serveWeb() {
  return new Promise(function (resolve) {
    const srv = http.createServer(function (req, res) {
      const raw = String(req.url || '/');
      const clean = decodeURIComponent(raw.split('?')[0]);
      const file = path.join(WEB, clean);
      if (file.indexOf(WEB) !== 0) { res.writeHead(403); res.end('forbidden'); return; }
      fs.readFile(file, function (err, data) {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        const type = MIME[path.extname(file)] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        res.end(data);
      });
    });
    srv.listen(0, '127.0.0.1', function () { resolve(srv); });
  });
}

// 生成 harness：一行一条 L.push，避免多行字符串踩坑
function harnessHtml() {
  const L = [];
  const p = function (s) { L.push(s); };
  p('<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>uiprobe</title>');
  // 必须和 index.html 的样式表顺序一致。这里以前还挂着 tokens/theme/app/v5
  // 四张旧表——index.html 早就换成 nx-* 四层了，所以那些断言其实是在测
  // 已经不再加载的样式，绿得毫无意义（改 nx 层完全测不到）。
  p('<link rel="stylesheet" href="/css/nx-tokens.css">');
  p('<link rel="stylesheet" href="/css/nx-base.css">');
  p('<link rel="stylesheet" href="/css/nx-components.css">');
  p('<link rel="stylesheet" href="/css/nx-views.css">');
  p('<link rel="stylesheet" href="/css/nx-legacy.css">');
  p('<script src="/vendor/marked.min.js"></script>');
  p('<script src="/vendor/highlight.min.js"></script>');
  p('<style>body{margin:0}#msgs{display:flex;flex-direction:column;gap:8px;width:820px;padding:14px;box-sizing:border-box}');
  p('#out{font:11px ui-monospace;white-space:pre-wrap;margin:8px}</style></head><body>');
  p('<div id="msgs"></div><span id="dot"></span><span id="stat"></span><button id="send">x</button>');
  // 运行面板骨架：与 index.html 里 .rdcol 的结构保持一致，否则测的不是同一份东西
  p('<div class="rdcol" id="runDock">'
    + '<section class="rdcard rd-card-plan"><header class="rdh"><span class="rdh-t">计划</span>'
    + '<span class="rdh-n" id="rdPlanCount">0 / 0</span><button class="rd-x" id="runDockClose"></button></header>'
    + '<div class="rdbody rd-plan" id="rdPlan"><div class="rd-empty">空</div></div></section>'
    + '<section class="rdcard rd-card-cmd"><header class="rdh"><span class="rdh-t">命令</span>'
    + '<span class="rdh-n" id="rdCmdCount">0</span></header>'
    + '<div class="rdbody rd-cmds" id="rdCmds"><div class="rd-empty">空</div></div></section>'
    + '</div>');
  p('<button id="btnDock"></button>');
  p('<pre id="out"></pre>');
  p('<script type="module">');
  p('import { bindEls, els, state } from "/js/state.js";');
  p('import { addTool, addToolCall, showPlan, endRun, renderMarkdown, streamRender, appendStreamSource, setStat } from "/js/views/chat.js";');
  p('import { bindDock, setDockOpen, dockClear, dockClearCmds } from "/js/views/rundock.js";');
  p('var R = [];');
  p('function ok(name, cond, extra) { R.push((cond ? "PASS " : "FAIL ") + name + (extra === undefined ? "" : "  [" + extra + "]")); }');
  p('function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }');
  p('var TICK = String.fromCharCode(96);');
  p('var FENCE = TICK + TICK + TICK;');
  p('function flushOut() { document.getElementById("out").textContent = R.join("\\n"); }');
  p('bindEls(); bindDock(); setDockOpen(true);');
  p('(async function () {');
  p('try {');
  // ---- A. 流式 markdown 增量渲染
  p('  var b = document.createElement("div"); b.className = "msg asst"; b.innerHTML = "<div class=\\"at\\"></div>";');
  p('  els.msgs.appendChild(b);');
  p('  var at = b.querySelector(".at");');
  p('  var DOC = "## 状态报告\\n\\n这是**粗体**和 " + TICK + "行内代码" + TICK + "。\\n\\n| 项 | 值 |\\n| --- | --- |\\n| 负载 | 0.09 |\\n\\n";');
  p('  streamRender(at, DOC); await sleep(250);');
  p('  ok("流式中：h2 已生成", !!at.querySelector("h2"));');
  p('  ok("流式中：strong 已生成", !!at.querySelector("strong"));');
  p('  ok("流式中：table 已生成", !!at.querySelector("table"));');
  p('  ok("流式中：无 ** 源码", at.textContent.indexOf("**") === -1, JSON.stringify(at.textContent.slice(0, 16)));');
  p('  ok("流式中：无 |---| 源码", at.textContent.indexOf("---|") === -1);');
  p('  ok("流式中：white-space=normal", getComputedStyle(at).whiteSpace === "normal", getComputedStyle(at).whiteSpace);');
  p('  streamRender(at, DOC + FENCE + "js\\nconst a = 1;\\n"); await sleep(250);');
  p('  ok("未闭合围栏不硬解析成代码块", at.querySelectorAll("pre").length === 0, at.querySelectorAll("pre").length);');
  p('  ok("未闭合围栏挂进 .md-tail", !!at.querySelector(".md-tail"));');
  p('  streamRender(at, DOC + FENCE + "js\\nconst a = 1;\\nconst b = 2;\\n" + FENCE + "\\n"); await sleep(250);');
  p('  ok("围栏闭合后生成代码块", at.querySelectorAll("pre code").length === 1, at.querySelectorAll("pre code").length);');
  p('  ok("闭合后 .md-tail 消失", !at.querySelector(".md-tail"));');
  p('  at.textContent += "\\n-- 完成 (3s) --"; appendStreamSource(at, "\\n-- 完成 (3s) --"); renderMarkdown(at);');
  p('  ok("收尾渲染后语法仍在", !!at.querySelector("strong") && !!at.querySelector("table") && at.querySelectorAll("pre code").length === 1);');
  p('  ok("收尾后完成标记保留", at.textContent.indexOf("完成 (3s)") !== -1);');
  p('  setStat("已连接", "live");');
  p('  ok("状态栏显示版本标记 md1", String(els.stat.textContent).indexOf("md1") !== -1, els.stat.textContent);');
  p('  ok("版本探针 __novaUI=md1", window.__novaUI === "md1", String(window.__novaUI));');
  p('  setStat("运行中", "busy");');
  p('  ok("运行中不显示版本后缀", String(els.stat.textContent).indexOf("md1") === -1, els.stat.textContent);');
  // ---- B. 过程输出进右侧运行面板（命令最多 5 条 / 计划在面板里 / 失败仍回正文）
  p('  var cmds = document.getElementById("rdCmds");');
  p('  addTool("⚙ ▸ terminal " + JSON.stringify({ command: "x".repeat(600) }));');
  p('  addTool("⚙   ↳ 输出行"); addTool("⚙   ↳ 第三行");');
  p('  ok("裸工具行进面板", cmds.querySelectorAll(".rd-line").length === 3, cmds.querySelectorAll(".rd-line").length);');
  p('  ok("正文里不再有折叠日志组", els.msgs.querySelectorAll(".logfold").length === 0);');
  p('  var line = cmds.querySelector(".rd-line");');
  p('  ok("面板单行高度受限(<=46px，两行封顶)", line.getBoundingClientRect().height <= 46, Math.round(line.getBoundingClientRect().height));');
  p('  ok("超长命令不撑破面板", cmds.scrollWidth <= cmds.clientWidth + 2, cmds.scrollWidth + "/" + cmds.clientWidth);');
  // 只留最新 5 条
  p('  for (var i = 0; i < 4; i++) addTool("⚙   ↳ 追加行" + i);');
  p('  var lines = cmds.querySelectorAll(".rd-line");');
  p('  ok("命令最多留 5 条", lines.length === 5, lines.length);');
  // 7 条里留最新 5 条：前两条（terminal JSON 与「↳ 输出行」）必须被淘汰
  p('  ok("淘汰的是最旧的两条", String(lines[0].textContent).indexOf("第三行") !== -1 && String(cmds.textContent).indexOf("输出行") === -1, lines[0].textContent.slice(0, 18));');
  p('  ok("最新一条在末尾", String(lines[4].textContent).indexOf("追加行3") !== -1, lines[4].textContent.slice(0, 18));');
  p('  ok("计数跟得上", String(document.getElementById("rdCmdCount").textContent) === "5", document.getElementById("rdCmdCount").textContent);');
  // 失败行：正文 + 面板都有
  p('  addTool("✗ boom");');
  p('  ok("✗ 行仍进正文（事故不能被搬走）", els.msgs.querySelectorAll(".msg.tool.bad").length === 1, els.msgs.querySelectorAll(".msg.tool.bad").length);');
  p('  ok("✗ 行面板里也留一份", String(cmds.textContent).indexOf("boom") !== -1);');
  // 结构化工具调用：面板原地更新，正文无卡片
  p('  addToolCall({ id: "tc1", tool: "terminal", args: "ls -la", output: "", status: "running" });');
  p('  var card = cmds.querySelector(".rd-cmd");');
  p('  ok("工具调用进面板", !!card);');
  p('  ok("正文里没有工具卡片", els.msgs.querySelectorAll(".msg.toolcard").length === 0);');
  p('  ok("运行中状态可见", card && card.classList.contains("running"), card ? card.className : "-");');
  p('  addToolCall({ id: "tc1", tool: "terminal", args: "ls -la", output: "a.txt\\nb.txt", status: "done" });');
  p('  ok("同一调用原地更新不重复", cmds.querySelectorAll(".rd-cmd").length === 1, cmds.querySelectorAll(".rd-cmd").length);');
  p('  ok("完成后状态是 ✓（不再一片灰药丸）", card && card.querySelector(".rc-st").textContent === "✓" && card.querySelector(".rc-st").classList.contains("ok"), card ? card.querySelector(".rc-st").textContent : "-");');
  p('  ok("参数显示命令本身而不是 JSON", card && card.querySelector(".rc-args").textContent === "ls -la", card ? card.querySelector(".rc-args").textContent : "-");');
  p('  ok("输出可展开", card && card.querySelector(".rc-out").textContent.indexOf("b.txt") !== -1);');
  p('  card.click();');
  p('  ok("点击展开输出", card && card.classList.contains("open"));');
  p('  card.click();');
  // 失败的工具调用：正文补一条红字
  p('  addToolCall({ id: "tc2", tool: "write_file", args: "x", output: "permission denied", status: "error" });');
  p('  ok("失败的工具调用在正文标红", els.msgs.querySelectorAll(".msg.tool.bad").length === 2, els.msgs.querySelectorAll(".msg.tool.bad").length);');
  // 计划进面板
  p('  showPlan([{ title: "步骤一", status: "completed" }, { title: "步骤二", status: "in_progress" }, { title: "步骤三", status: "pending" }], "conv1");');
  p('  var plan = document.getElementById("rdPlan");');
  p('  ok("计划进面板", plan.querySelectorAll(".rd-step").length === 3, plan.querySelectorAll(".rd-step").length);');
  p('  ok("计划计数 1 / 3", String(document.getElementById("rdPlanCount").textContent) === "1 / 3", document.getElementById("rdPlanCount").textContent);');
  p('  ok("在跑的那步有高亮类", !!plan.querySelector(".rd-step.ps-run"));');
  p('  ok("完成的步骤划线类", !!plan.querySelector(".rd-step.ps-done"));');
  p('  ok("正文里没有计划卡片", els.msgs.querySelectorAll(".plancard").length === 0);');
  // 换一轮 vs 换会话：命令跟轮次走，计划跟会话走
  p('  dockClearCmds();');
  p('  ok("新一轮清空命令区", document.getElementById("rdCmds").querySelectorAll(".rd-line, .rd-cmd").length === 0, document.getElementById("rdCmds").children.length);');
  p('  ok("新一轮计划还在（同一会话常驻）", document.getElementById("rdPlan").querySelectorAll(".rd-step").length === 3);');
  p('  dockClear("conv2");');
  p('  ok("换会话才清计划区", document.getElementById("rdPlan").querySelectorAll(".rd-step").length === 0);');
  p('  ok("空态只留卡头", document.querySelector(".rd-card-plan").classList.contains("is-empty"));');
  p('} catch (e) {');
  p('  R.push("FAIL 运行异常: " + (e && e.message));');
  p('}');
  p('flushOut();');
  p('})();');
  p('</script></body></html>');
  return L.join('\n');
}

function extractOut(dom) {
  const open = '<pre id="out"';
  const i = dom.indexOf(open);
  if (i === -1) return null;
  const gt = dom.indexOf('>', i);
  const end = dom.indexOf('</pre>', gt);
  if (gt === -1 || end === -1) return null;
  return dom.slice(gt + 1, end)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// 关键：不能用 spawnSync —— 它会阻塞本进程的事件循环，而静态服务器就跑在本进程里，
// 于是浏览器发出的请求永远拿不到响应，--dump-dom 只能得到空白（真踩过这个坑）。
function runBrowser(chrome, args) {
  return new Promise(function (resolve) {
    const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', function (d) { out += d; });
    child.stderr.on('data', function (d) { err += d; });
    const timer = setTimeout(function () { try { child.kill('SIGKILL'); } catch (e) {} }, 180000);
    child.on('close', function (code, signal) {
      clearTimeout(timer);
      resolve({ stdout: out, stderr: err, status: code, signal: signal });
    });
  });
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.log('[check:ui] 未找到 Chromium/Chrome，跳过（用 CHROME_BIN 指定路径）');
    process.exit(0);
  }
  fs.writeFileSync(HARNESS_PATH, harnessHtml(), 'utf8');
  const srv = await serveWeb();
  const port = srv.address().port;
  const url = 'http://127.0.0.1:' + port + '/_uiprobe.html';
  const r = await runBrowser(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--window-size=1280,900', '--virtual-time-budget=12000', '--dump-dom', url,
  ]);
  srv.close();

  const dom = r.stdout || '';
  const out = extractOut(dom);
  if (out === null) {
    console.error('[check:ui] 页面没有产出结果（浏览器起来了但脚本没跑完）。');
    console.error('  harness: ' + HARNESS_PATH + (process.env.KEEP_HARNESS ? '' : '  （KEEP_HARNESS=1 可保留）'));
    const err = String(r.stderr || '').split('\n').filter(function (l) {
      return l.indexOf('CONSOLE') !== -1 || l.indexOf('ERROR') !== -1 || l.indexOf('Uncaught') !== -1;
    }).slice(0, 12);
    if (err.length) console.error('  浏览器日志:\n    ' + err.join('\n    '));
    console.error('  退出码: ' + r.status + '  超时标志: ' + (r.signal || '-'));
    if (!process.env.KEEP_HARNESS) { try { fs.unlinkSync(HARNESS_PATH); } catch (e) {} }
    process.exit(1);
  }

  const lines = out.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
  for (let i = 0; i < lines.length; i++) console.log('  ' + lines[i]);
  const fail = lines.filter(function (l) { return l.indexOf('FAIL') === 0; });
  const pass = lines.filter(function (l) { return l.indexOf('PASS') === 0; });
  console.log('\n[check:ui] ' + pass.length + ' 通过 / ' + fail.length + ' 失败（' + chrome + '）');
  if (!process.env.KEEP_HARNESS) { try { fs.unlinkSync(HARNESS_PATH); } catch (e) {} }
  process.exit(fail.length ? 1 : 0);
}

main().catch(function (e) {
  console.error('[check:ui] 自检脚本自身出错: ' + (e && e.message));
  try { fs.unlinkSync(HARNESS_PATH); } catch (x) {}
  process.exit(1);
});
