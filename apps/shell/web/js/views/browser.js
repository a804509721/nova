/* ===== 浏览器面板：轮询内核 BrowserTool 的画面直播 =====
   内核每次 browser 动作后把画面落成 .nova/browser/panel.jpg + state.json，
   这边 1.5s 轮询两个轻端点：有新画面就换图，状态条显示 标题 · 动作。
   设计取舍：轮询而不是 WS 推——面板是低频附加体验，1.5s 延迟换来零协议改动；
   打开抽屉才开始轮询，关掉即停，不给服务器添常驻负担。 */

import { getJSON } from '../api.js';

let pollTimer = 0;
let lastMtime = 0;

export function initBrowser() {
  const t = document.getElementById('btnBrowserToggle');
  if (t) t.onclick = toggleBrowserPanel;
  const c = document.getElementById('browserClose');
  if (c) c.onclick = closeBrowserPanel;
}

function toggleBrowserPanel() {
  const v = document.getElementById('viewBrowser');
  if (!v) return;
  const on = !v.classList.contains('active');
  v.classList.toggle('active', on);
  if (on) startPoll(); else stopPoll();
}

function closeBrowserPanel() {
  const v = document.getElementById('viewBrowser');
  if (v) v.classList.remove('active');
  stopPoll();
}

function startPoll() {
  stopPoll();
  tick();
  pollTimer = setInterval(tick, 1500);
}

function stopPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
  lastMtime = 0; // 下次打开强制刷一次
}

async function tick() {
  const img = document.getElementById('browserShot');
  const empty = document.getElementById('browserEmpty');
  const st = document.getElementById('browserStatus');
  if (!img || !st) return;
  let j;
  try { j = await getJSON('/api/browser/panel.json'); } catch { return; }
  if (j.active && j.mtime) {
    empty.hidden = true;
    img.hidden = false;
    if (j.mtime !== lastMtime) { lastMtime = j.mtime; img.src = `/api/browser/panel.jpg?ts=${j.mtime}&token=${encodeURIComponent(window.NOVA_TOKEN || '')}`; }
    st.textContent = (j.title || j.url || '浏览中') + (j.action ? ` · ${j.action}` : '');
  } else {
    img.hidden = true;
    empty.hidden = false;
    lastMtime = 0;
    st.textContent = '空闲';
  }
}
