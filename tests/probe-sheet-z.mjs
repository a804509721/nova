// 复现 + 回归：「窄屏下点模型选择没反应」。
//
// 背景：≤900px 时会话面板是覆盖式抽屉，抽屉打开时 body 上没有 panel-hidden，
// 于是 .nx-scrim（z-index 140）是 display:block。模型弹层 .sheet 原来是 z-index 50，
// 结果弹层确实弹出来了，但整个屏幕的点击都被遮罩接走 → 用户感知为"点不开"。
//
// 判定标准不看 CSS 数值，只看行为：点一个模型选项，state.currentModel 变没变。
// 用法: node tests/probe-sheet-z.mjs <port> <token> [宽] [高]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = process.argv[2] || '53888';
const TOKEN = process.argv[3] || '';
const VW = Number(process.argv[4] || 390);
const VH = Number(process.argv[5] || 844);
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const DBG = 9334;

const profile = mkdtempSync(join(tmpdir(), 'edge-probe-'));
const edge = spawn(EDGE, [
  '--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let page;
for (let i = 0; i < 40; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json();
    page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page) break;
  } catch {}
  await sleep(250);
}
if (!page) { edge.kill(); throw new Error('连不上 DevTools'); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const waiting = new Map();
const errors = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    errors.push('EXCEPTION: ' + (d.exception?.description || d.text));
  }
};
const send = (method, params = {}) => {
  const id = ++seq;
  return new Promise((res) => { waiting.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
};
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.result?.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: 1, mobile: VW <= 900 });
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });
await sleep(3500);

// 打开抽屉（模拟手机点汉堡）
await ev(`document.body.classList.remove('panel-hidden')`);
await sleep(400);
const drawerOpen = await ev(`!document.body.classList.contains('panel-hidden')`);

// 点模型行
await ev(`document.getElementById('modelSel').click()`);
await sleep(300);

const geom = await ev(`(() => {
  const sheet = document.getElementById('sheet');
  const scrim = document.getElementById('nxScrim');
  const opt = document.querySelector('.sheetopt[data-id="huoshan"]');
  const b = opt ? opt.getBoundingClientRect() : null;
  const hit = b ? document.elementFromPoint(Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2)) : null;
  return {
    drawerOpen: !document.body.classList.contains('panel-hidden'),
    sheetOpen: sheet.classList.contains('show'),
    sheetZ: getComputedStyle(sheet).zIndex,
    scrimDisplay: scrim ? getComputedStyle(scrim).display : 'n/a',
    /** 模型选项中心点接住点击的元素：落在 .sheetopt 内才算没被挡 */
    hitAtOption: hit ? (hit.id || hit.className || hit.tagName) : 'none',
  };
})()`);

const before = await ev(`window.__nova_state && window.__nova_state.currentModel`);
await ev(`(() => {
  const opt = document.querySelector('.sheetopt[data-id="huoshan"]');
  const b = opt.getBoundingClientRect();
  const el = document.elementFromPoint(Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2));
  if (el) el.click();
})()`);
await sleep(600);
const after = await ev(`window.__nova_state && window.__nova_state.currentModel`);

console.log(JSON.stringify({ viewport: `${VW}x${VH}`, drawerOpenedFirst: drawerOpen, ...geom, modelBefore: before, modelAfter: after }, null, 2));
if (errors.length) console.log('\n页面 JS 异常:\n' + errors.slice(0, 5).join('\n'));

const shot = await send('Page.captureScreenshot', {});
if (shot.result?.data) writeFileSync('tests/probe-sheet-z.png', Buffer.from(shot.result.data, 'base64'));

ws.close();
edge.kill();

if (before === after) {
  console.log('\n❌ FAIL：点了模型选项但当前模型没变 —— 弹层被遮挡');
  process.exit(1);
}
console.log('\n✅ PASS：点一下即切换成功');
process.exit(0);
