/* ===== 浏览器面板：右下悬浮画中画，跟随内核 BrowserTool 的画面直播 =====
   内核每次 browser 动作后写 .nova/browser/panel.jpg + state.json，
   这边 1.5s 轮询两个轻端点：AI 一开浏览器小窗自动浮出，关掉自动缩回。

   设计取舍：
   - 轮询而不是 WS 推 —— 低频附加体验，1.5s 延迟换零协议改动。
   - 平时连轮询都不开，只有「用户钉住」或「检测到会话在跑」时才轮询，
     避免给服务器添常驻负担；会话跑起来时才有浏览器动作。
   - 用户点地球图标 = 钉住（一直显示），点 × = 取消钉住并立刻缩回。 */

import { getJSON, sendJSON } from '../api.js';

let pollTimer = 0;
let lastMtime = 0;
let pinned = false;
let dragState = null;
let taken = false;      // 用户是否接管了 AI 的浏览器
let actBusy = false;    // 手动动作串行，避免连点打乱顺序
let actQueue = [];      // 连点排队而不是丢弃：快速点两下应该点两次
let shotCheck = null;   // 点击后等新截图的定时器
let usedThisRun = false; // 本轮是否真的调用过 browser 工具（面板只认这个，不认残留的 state.active）

export function initBrowser() {
  const t = document.getElementById('btnBrowserToggle');
  if (t) t.onclick = toggleBrowserPanel;
  const c = document.getElementById('browserClose');
  if (c) c.onclick = closeBrowserPanel;
  bindManual();
  const bar = document.querySelector('#viewBrowser .termbar');
  if (bar) {
    bar.addEventListener('pointerdown', onDragStart);
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragEnd);
  }
  restoreGeom();
  initResize();
  // 排障钩子：远程看面板时可远距离确认接管/请求状态，和 window.__novaUI 同一定位
  if (typeof window !== 'undefined') window.__brState = () => ({ taken, actBusy, pinned, usedThisRun });
  // 面板只在「本轮真的调过 browser 工具」时浮出。原来是「会话在跑就轮询」，
  // 而内核浏览器闲置 180s 才关：上一轮开过之后，接下来每一轮纯聊天都会读到残留的
  // state.active=true，面板次次弹出来。改成本轮实际调用驱动（ws.js 的进度总线打点）。
  window.addEventListener('nova-assistant-run-start', () => {
    usedThisRun = false;
    const v = document.getElementById('viewBrowser');
    if (v && !pinned) v.classList.remove('active');
    stopPoll();
    lastMtime = 0;
  });
  window.addEventListener('nova-assistant-tool-call', e => {
    const tool = String((e.detail && e.detail.tool) || '');
    if (!/browser/i.test(tool)) return;
    usedThisRun = true;
    if (!pollTimer) startPoll();
  });
  // 每 2 秒扫一眼：只有「本轮用过浏览器 + 会话还在跑」或「用户钉住」才继续轮询；
  // 会话结束自动缩回，纯聊天轮次根本不轮询，更不会浮出。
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
  if (pinned || (usedThisRun && running)) {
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
  if (taken) { act({ action: 'release' }); setTaken(false); }   // 关面板等于交还，别留着门闩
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
    // 只有本轮真的调过 browser 才自动浮出；否则 state.active 是上一轮的残留，
    // 别让它把面板弹到正在纯聊天的用户面前（用户已明确抱怨过）。
    if (!pinned && usedThisRun) v.classList.add('active');
    empty.hidden = true;
    img.hidden = false;
    if (j.mtime !== lastMtime) {
      lastMtime = j.mtime;
      img.src = `/api/browser/panel.jpg?ts=${j.mtime}&token=${encodeURIComponent(window.NOVA_TOKEN || '')}`;
    }
    st.textContent = (j.title || j.url || '浏览中') + (j.action ? ` · ${j.action}` : '');
    if (typeof j.manual === 'boolean' && j.manual !== taken) setTaken(j.manual);
  } else {
    if (!pinned) v.classList.remove('active'); // 浏览器关闭 → 缩回
    img.hidden = true;
    empty.hidden = false;
    lastMtime = 0;
    st.textContent = '空闲';
    if (taken) setTaken(false);                // 浏览器都没了，别把 AI 锁在门外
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

/* ── 人工接管 ──────────────────────────────────────────────────────────
   点画面 = 在内核那个页面点同一坐标；滚轮 = 页面滚动；输入条 = 键盘打字。
   内核在 manual=true 时直通这些动作，AI 的动作被门闩挡到「交还」为止。 */
function bindManual() {
  const btn = document.getElementById('browserTake');
  if (btn) btn.onclick = toggleTakeover;
  const img = document.getElementById('browserShot');
  if (img) {
    img.addEventListener('click', onShotClick);
    img.addEventListener('wheel', onShotWheel, { passive: false });
  }
  const txt = document.getElementById('browserText');
  if (txt) txt.addEventListener('keydown', e => {
    e.stopPropagation();                         // 别把 Esc 递给全屏、空格递给页面滚动
    if (e.key === 'Enter') { e.preventDefault(); sendText(); }
    if (e.key === 'Escape') { e.preventDefault(); if (taken) toggleTakeover(); }
  });
  const enter = document.getElementById('browserEnter');
  if (enter) enter.onclick = () => act({ action: 'press', key: 'Enter' });
}

async function toggleTakeover() {
  const next = !taken;
  if (await act({ action: next ? 'takeover' : 'release' })) setTaken(next);
}

function setTaken(v) {
  taken = v;
  const dock = document.getElementById('viewBrowser');
  const btn = document.getElementById('browserTake');
  const hint = document.getElementById('browserHint');
  const bar = document.getElementById('browserInputBar');
  const img = document.getElementById('browserShot');
  if (dock) dock.classList.toggle('taken', v);
  if (btn) {
    btn.textContent = v ? '交还' : '我来';
    btn.title = v ? '交还给 AI 继续操作' : '我来操作这个页面（AI 会停下等你）';
  }
  if (hint) hint.hidden = !v;
  if (bar) bar.hidden = !v;
  if (img) img.classList.toggle('interactive', v);
  if (v && txtEl()) txtEl().focus();
}
function txtEl() { return document.getElementById('browserText'); }

function sendText() {
  const txt = txtEl();
  if (!txt) return;
  const v = txt.value;
  txt.value = '';
  if (v) act({ action: 'type', text: v });
}

/* 点画面就插手：没接管时先自动接管，再点这一下。
   原实现要求先点标题栏「我来」再点画面，很多人第一下点了没反应就以为坏了。 */
async function onShotClick(e) {
  const xy = toPageXY(e);
  if (!xy) return;
  if (!taken) {
    if (!await act({ action: 'takeover' })) return;
    setTaken(true);
  }
  clickMark(xy.x, xy.y);                        // 立刻给反馈，不等截图
  act({ action: 'click_xy', x: xy.x, y: xy.y });
}
async function onShotWheel(e) {
  const xy = toPageXY(e);
  if (!xy) return;
  e.preventDefault();
  if (!taken) {
    if (!await act({ action: 'takeover' })) return;
    setTaken(true);
  }
  if (e.deltaY) act({ action: 'wheel', x: xy.x, y: xy.y, dy: Math.round(e.deltaY) });
}

/* 点击落点画一个圈：截图回传要 1~2 秒，没这个圈用户根本不知道点没点上。 */
function clickMark(pageX, pageY) {
  const img = document.getElementById('browserShot');
  if (!img) return;
  const r = img.getBoundingClientRect();
  const nw = img.naturalWidth || 1440, nh = img.naturalHeight || 900;
  const scale = Math.min(r.width / nw, r.height / nh);
  const offX = (r.width - nw * scale) / 2;
  const dot = document.createElement('span');
  dot.className = 'br-clickmark';
  dot.style.left = Math.round(img.offsetLeft + offX + pageX * scale) + 'px';
  dot.style.top = Math.round(img.offsetTop + pageY * scale) + 'px';
  img.parentElement.appendChild(dot);
  setTimeout(() => dot.remove(), 700);
}

/* 截图是 1440×900 的视口，面板里 object-fit:contain 缩放且水平居中、顶部对齐。
   把面板上的点击反算回页面坐标；点在 letterbox 留白区就忽略。 */
function toPageXY(e) {
  const img = document.getElementById('browserShot');
  if (!img || img.hidden) return null;
  const r = img.getBoundingClientRect();
  const nw = img.naturalWidth || 1440, nh = img.naturalHeight || 900;
  if (!r.width || !r.height) return null;
  const scale = Math.min(r.width / nw, r.height / nh);
  const offX = (r.width - nw * scale) / 2;
  const x = (e.clientX - r.left - offX) / scale;
  const y = (e.clientY - r.top) / scale;
  if (x < 0 || x > nw || y < 0 || y > nh) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

async function act(body) {
  actQueue.push(body);                           // 连点排队，第二下不会被第一下吞掉
  if (actBusy) return true;
  actBusy = true;
  let ok = true;
  while (actQueue.length) {
    const b = actQueue.shift();
    try {
      const r = await sendJSON('/api/browser/act', 'POST', b);
      if (!r.ok) throw new Error(r.error || '操作失败');
      if (b.action === 'takeover' || b.action === 'release') await tick();
      else await waitFresh();                    // 动作有画面变化：盯到新截图再返回
    } catch (e) {
      ok = false;
      const st = document.getElementById('browserStatus');
      if (st) {
        st.textContent = '操作失败：' + ((e && e.message) || e);
        st.classList.add('br-err');
        setTimeout(() => st.classList.remove('br-err'), 2600);
      }
    }
  }
  actBusy = false;
  return ok;
}

/* 动作发出去后截图要等内核写完。原实现立刻 tick 拿到的还是旧图，
   看着就像"点了没反应"。这里盯 mtime 变化，最多等 3 秒，拿到新图就换。 */
function waitFresh() {
  if (shotCheck) clearTimeout(shotCheck);
  const before = lastMtime;
  return new Promise(resolve => {
    let n = 0;
    const step = async () => {
      let j = null;
      try { j = await getJSON('/api/browser/panel.json'); } catch {}
      if (j && j.active && j.mtime && j.mtime !== before) {
        applyPanel(j);
        shotCheck = null;
        resolve(true);
        return;
      }
      if (++n >= 12) {                           // 3 秒还没新图就算了，别卡住队列
        shotCheck = null;
        resolve(false);
        return;
      }
      shotCheck = setTimeout(step, 250);
    };
    shotCheck = setTimeout(step, 250);
  });
}

function applyPanel(j) {
  const img = document.getElementById('browserShot');
  const st = document.getElementById('browserStatus');
  const v = document.getElementById('viewBrowser');
  if (!img || !st || !v) return;
  lastMtime = j.mtime;
  img.src = `/api/browser/panel.jpg?ts=${j.mtime}&token=${encodeURIComponent(window.NOVA_TOKEN || '')}`;
  img.hidden = false;
  const empty = document.getElementById('browserEmpty');
  if (empty) empty.hidden = true;
  st.textContent = (j.title || j.url || '浏览中') + (j.action ? ` · ${j.action}` : '');
  if (typeof j.manual === 'boolean' && j.manual !== taken) setTaken(j.manual);
}
