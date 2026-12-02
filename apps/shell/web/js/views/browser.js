/* ===== 浏览器面板：右下悬浮画中画，跟随内核 BrowserTool 的画面直播 =====
   内核每次 browser 动作后写 .nova/browser/panel.jpg + state.json，
   这边 1.5s 轮询两个轻端点：AI 一开浏览器小窗自动浮出，关掉自动缩回。

   设计取舍：
   - 轮询而不是 WS 推 —— 低频附加体验，1.5s 延迟换零协议改动。
   - 平时连轮询都不开，只有「用户钉住」或「检测到会话在跑」时才轮询，
     避免给服务器添常驻负担；会话跑起来时才有浏览器动作。
   - 用户点地球图标 = 钉住（一直显示），点 × = 取消钉住并立刻缩回。 */

import { getJSON } from '../api.js';

let pollTimer = 0;
let lastMtime = 0;
let pinned = false;
let dragState = null;

export function initBrowser() {
  const t = document.getElementById('btnBrowserToggle');
  if (t) t.onclick = toggleBrowserPanel;
  const c = document.getElementById('browserClose');
  if (c) c.onclick = closeBrowserPanel;
  const bar = document.querySelector('#viewBrowser .termbar');
  if (bar) {
    bar.addEventListener('pointerdown', onDragStart);
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragEnd);
  }
  restoreGeom();
  initResize();
  // 每 2 秒扫一眼：会话在跑就开轮询（浏览器动作只可能发生在跑的期间），
  // 没跑且没钉住就停轮询并让小窗自动缩回。
  setInterval(watchRunning, 2000);
}

function watchRunning() {
  const v = document.getElementById('viewBrowser');
  if (!v) return;
  // 读对话区的运行状态：顶部 stat 的 dot 或 Nova 自己的 state 都行，
  // 这里用 DOM 上现成的标志（ws.js 会切 .busy）。
  let running = false;
  try {
    const dot = document.getElementById('dot');
    const stat = document.getElementById('stat');
    running = !!(dot && dot.classList.contains('busy')) ||
              !!(stat && /思考|等待模型|运行中|进行中/.test(stat.textContent || ''));
  } catch {}
  if (pinned || running) {
    if (!pollTimer) startPoll();
  } else {
    stopPoll();
    v.classList.remove('active');   // 会话结束 → 自动缩回
    lastMtime = 0;
  }
}

function toggleBrowserPanel() {
  const v = document.getElementById('viewBrowser');
  if (!v) return;
  pinned = !pinned;
  v.classList.toggle('pinned', pinned);
  if (pinned) startPoll();
  else if (!pollTimer) tick();      // 取消钉住时刷一次，让 active 状态决定去留
}

function closeBrowserPanel() {
  const v = document.getElementById('viewBrowser');
  pinned = false;
  if (v) {
    v.classList.remove('pinned');
    v.classList.remove('active');
  }
  stopPoll();
}

function startPoll() {
  stopPoll();
  tick();
  pollTimer = setInterval(tick, 1500);
}

function stopPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
}

async function tick() {
  const img = document.getElementById('browserShot');
  const empty = document.getElementById('browserEmpty');
  const st = document.getElementById('browserStatus');
  const v = document.getElementById('viewBrowser');
  if (!img || !st || !v) return;
  let j;
  try { j = await getJSON('/api/browser/panel.json'); } catch { return; }
  if (j.active && j.mtime) {
    if (!pinned) v.classList.add('active');   // AI 开浏览器 → 自动浮出
    empty.hidden = true;
    img.hidden = false;
    if (j.mtime !== lastMtime) {
      lastMtime = j.mtime;
      img.src = `/api/browser/panel.jpg?ts=${j.mtime}&token=${encodeURIComponent(window.NOVA_TOKEN || '')}`;
    }
    st.textContent = (j.title || j.url || '浏览中') + (j.action ? ` · ${j.action}` : '');
  } else {
    if (!pinned) v.classList.remove('active'); // 浏览器关闭 → 缩回
    img.hidden = true;
    empty.hidden = false;
    lastMtime = 0;
    st.textContent = '空闲';
  }
}

// ── 拖动：按住标题栏换位置，松手把坐标写进 CSS 变量（下次打开还在原地）──
function onDragStart(e) {
  if (e.target.closest('.termbtn')) return;   // 点关闭按钮不拖
  const v = document.getElementById('viewBrowser');
  if (!v) return;
  const r = v.getBoundingClientRect();
  dragState = { sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, v };
  v.classList.add('dragging');
  try { v.setPointerCapture(e.pointerId); } catch {}
  e.preventDefault();
}
function onDragMove(e) {
  if (!dragState) return;
  const { sx, sy, v } = dragState;
  if (dragState.mode === 'resize') {              // 拖右下角：改尺寸，别超过视口
    const w = Math.max(240, Math.min(innerWidth - 24, dragState.w + e.clientX - sx));
    const h = Math.max(150, Math.min(innerHeight - 24, dragState.h + e.clientY - sy));
    v.style.width = w + 'px';
    v.style.height = h + 'px';
    return;
  }
  const { left, top } = dragState;
  const vw = innerWidth, vh = innerHeight;
  const x = Math.max(4, Math.min(vw - 80, left + e.clientX - sx));
  const y = Math.max(4, Math.min(vh - 40, top + e.clientY - sy));
  v.style.left = x + 'px';
  v.style.top = y + 'px';
  v.style.right = 'auto';
  v.style.bottom = 'auto';
}
function onDragEnd() {
  if (!dragState) return;
  const { v } = dragState;
  v.classList.remove('dragging');
  dragState = null;
  saveGeom(v);                                   // 位置/尺寸都记下来，下次还在这儿
}

/* ── 尺寸与位置记忆 ──
   小窗默认 340×210 只够看个大概，页面元素密的时候（登录框、按钮）根本认不出。
   右下角给一个拖拽手柄改大小，双击画面在「小窗 / 大窗」之间切。 */
function saveGeom(v) {
  try {
    if (v.classList.contains('zoom')) return;    // 放大态不覆盖用户自己调好的尺寸
    const r = v.getBoundingClientRect();
    localStorage.setItem('nova.browser.geom', JSON.stringify({
      w: Math.round(r.width), h: Math.round(r.height),
      left: Math.round(r.left), top: Math.round(r.top),
    }));
  } catch {}
}
function restoreGeom() {
  const v = document.getElementById('viewBrowser');
  if (!v) return;
  let g = null;
  try { g = JSON.parse(localStorage.getItem('nova.browser.geom') || 'null'); } catch {}
  if (!g) return;
  if (g.w) v.style.width = Math.max(240, Math.min(innerWidth - 24, g.w)) + 'px';
  if (g.h) v.style.height = Math.max(150, Math.min(innerHeight - 24, g.h)) + 'px';
  if (g.left != null && g.top != null) {
    v.style.left = Math.max(4, Math.min(innerWidth - 120, g.left)) + 'px';
    v.style.top = Math.max(4, Math.min(innerHeight - 60, g.top)) + 'px';
    v.style.right = 'auto';
    v.style.bottom = 'auto';
  }
}
function initResize() {
  const v = document.getElementById('viewBrowser');
  if (!v) return;
  let h = v.querySelector('.br-resize');
  if (!h) {
    h = document.createElement('div');
    h.className = 'br-resize';
    h.title = '拖动调整大小 · 双击画面放大';
    v.appendChild(h);
  }
  h.addEventListener('pointerdown', e => {
    const r = v.getBoundingClientRect();
    dragState = { mode: 'resize', sx: e.clientX, sy: e.clientY, w: r.width, h: r.height, v };
    v.classList.add('dragging');
    try { h.setPointerCapture(e.pointerId); } catch {}
    e.stopPropagation();
    e.preventDefault();
  });
  const img = document.getElementById('browserShot');
  if (img) img.addEventListener('dblclick', () => { v.classList.toggle('zoom'); });
}
