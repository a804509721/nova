/* ============================================================
   右侧运行面板（计划 / 命令）
   ------------------------------------------------------------
   为什么单独一个模块：这份东西只做一件事——把「过程」从正文里搬走。

   以前的痛：命令 JSON、多行输出、每个工具调用的卡片，和正文挤在同一条流里。
   一屏就被过程塞满，读结论要往下滚很久；滚上去的时候它还在动。
   现在的规矩：
     - 工具调用 / 命令输出只进这个面板，正文只留结论和失败；
     - 命令**只留最新 5 条**（更多会盖住计划区，而且旧命令没人翻）；
     - 计划单独一块，随时能看到「做到第几步、哪步在跑、哪步还没动」；
     - 面板是占位式的：打开时正文列整体让出宽度，不遮对话。

   为什么错误行还要回正文：事故不能被折叠进侧栏。面板里也留一份，
   但正文的 ✗/⚠ 必须常显——那是最需要一眼看到的东西。
   ============================================================ */
import { icon, toolIcon, toolKind } from '../icons.js';

const MAX_CMDS = 5;          // 面板里最多留几条命令
const MAX_LINES = 5;         // 纯文本日志行同样封顶

let _lines = [];             // 纯文本日志行（tool / 命令回显）
let _cards = [];             // 结构化工具调用（原地更新，不重排）
let _cardSeq = 0;            // 没有 id 的调用的稳定键
let _plan = [];              // 最近一次计划
let _planConv = null;

const PLAN_ICON = { pending: '○', in_progress: '◐', completed: '✓' };
const PLAN_CLS = { pending: 'ps-pend', in_progress: 'ps-run', completed: 'ps-done' };

function el(id) { return document.getElementById(id); }

/** 面板是否打开（窄屏默认关闭，宽屏默认打开） */
export function isDockOpen() {
  return document.body.classList.contains('dock-open');
}

export function setDockOpen(on) {
  document.body.classList.toggle('dock-open', !!on);
  const btn = el('btnDock');
  if (btn) btn.classList.toggle('on', !!on);
  try { localStorage.setItem('nova_dock', on ? '1' : '0'); } catch {}
  // 正文列宽度变了：把视图滚回底部，避免看起来停在半空
  const msgs = el('msgs');
  if (msgs && on) msgs.scrollTop = msgs.scrollHeight;
}

export function toggleDock() { setDockOpen(!isDockOpen()); }

/** 页面初始化：默认状态 + 按钮绑定（宽屏默认开，窄屏默认关） */
export function bindDock() {
  const saved = (() => { try { return localStorage.getItem('nova_dock'); } catch { return null; } })();
  const wantsOpen = saved === null ? window.innerWidth > 1180 : saved === '1';
  setDockOpen(wantsOpen);
  const btn = el('btnDock');
  if (btn) btn.onclick = toggleDock;
  const close = el('runDockClose');
  if (close) close.onclick = () => setDockOpen(false);
  renderCmds();
  renderPlan();
}

/* ---------------- 命令区 ---------------- */

function syncCount() {
  const c = el('rdCmdCount');
  if (c) c.textContent = String(_lines.length + _cards.length);
}

function scrollCmdsToEnd() {
  const box = el('rdCmds');
  if (!box) return;
  // 实时滚动：只在新条目进来时贴底，用户手动往上翻不要抢
  box.scrollTop = box.scrollHeight;
}

function renderCmds() {
  const box = el('rdCmds');
  if (!box) return;
  box.innerHTML = '';
  const empty = _lines.length === 0 && _cards.length === 0;
  if (empty) {
    const d = document.createElement('div');
    d.className = 'rd-empty';
    d.textContent = '还没有命令';
    box.appendChild(d);
    syncCount();
    return;
  }
  for (const line of _lines) box.appendChild(line.node);
  for (const card of _cards) box.appendChild(card.node);
  syncCount();
  scrollCmdsToEnd();
}

/** 纯文本过程行（WS 的 tool 消息 / 命令回显）。失败行调用方自己决定是否也进正文。 */
export function dockAddLine(text) {
  const t = String(text == null ? '' : text).replace(/^⚙\s*/, '').trim();
  if (!t) return;
  const node = document.createElement('div');
  node.className = 'rd-line';
  node.textContent = t;
  node.onclick = () => { node.classList.toggle('open'); };
  _lines.push({ node });
  if (_lines.length > MAX_LINES) {
    const drop = _lines.shift();
    try { drop.node.remove(); } catch {}
  }
  // 增量：不整体重绘，避免已展开的行被折叠回去
  const box = el('rdCmds');
  if (box && box.querySelector('.rd-empty')) box.innerHTML = '';
  if (box) box.appendChild(node);
  syncCount();
  scrollCmdsToEnd();
}

/** 结构化工具调用（WS 的 tool_call 消息）：同一 id 原地更新状态与输出。 */
export function dockToolCall(tc) {
  if (!tc) return;
  const key = tc.id != null ? String(tc.id) : ('t' + (++_cardSeq));
  let card = _cards.find(c => c.key === key);
  if (!card) {
    const node = document.createElement('div');
    node.className = 'rd-cmd';
    // 两行结构：名字 + 状态在同一行，参数单独一行。
    // 面板只有 328px，名字和参数挤一行必然互相截断（实测过，读不出是什么）。
    node.innerHTML = '<div class="rc-top">'
      + '<span class="rc-ico"></span><span class="rc-name"></span>'
      + '<span class="rc-st"></span></div>'
      + '<div class="rc-args"></div>'
      + '<div class="rc-out"></div>';
    node.onclick = () => node.classList.toggle('open');
    card = { key, node };
    _cards.push(card);
    if (_cards.length > MAX_CMDS) {
      const drop = _cards.shift();
      try { drop.node.remove(); } catch {}
    }
    const box = el('rdCmds');
    if (box && box.querySelector('.rd-empty')) box.innerHTML = '';
    if (box) box.appendChild(node);
  }
  const running = tc.status === 'running';
  const err = tc.status === 'error' || tc.isError;
  card.node.className = 'rd-cmd' + (running ? ' running' : '') + (err ? ' err' : '')
    + (card.node.classList.contains('open') ? ' open' : '');
  const ico = card.node.querySelector('.rc-ico');
  if (ico) ico.innerHTML = running
    ? '<span class="tc-spin" style="display:inline-block;vertical-align:-2px">' + icon('loader') + '</span>'
    : toolIcon(tc.tool);
  const kind = toolKind(tc.tool);
  if (ico) ico.className = 'rc-ico tc-kind-' + kind;
  const name = card.node.querySelector('.rc-name');
  if (name) name.textContent = tc.tool || 'tool';
  const args = card.node.querySelector('.rc-args');
  if (args) {
    const a = String(tc.args || '').replace(/\s+/g, ' ').trim();
    args.textContent = a || (running ? '执行中…' : '');
    args.title = a.slice(0, 400);
  }
  const st = card.node.querySelector('.rc-st');
  if (st) st.textContent = running ? '运行中' : (err ? '失败' : '完成');
  const out = card.node.querySelector('.rc-out');
  if (out && (tc.output || err)) out.textContent = String(tc.output || '').slice(0, 4000);
  syncCount();
  scrollCmdsToEnd();
}

/* ---------------- 计划区 ---------------- */

function renderPlan() {
  const box = el('rdPlan');
  const cnt = el('rdPlanCount');
  if (!box) return;
  const steps = _plan || [];
  const done = steps.filter(s => s.status === 'completed').length;
  if (cnt) cnt.textContent = done + ' / ' + steps.length;
  box.innerHTML = '';
  if (!steps.length) {
    const d = document.createElement('div');
    d.className = 'rd-empty';
    d.textContent = '这一轮还没有计划';
    box.appendChild(d);
    return;
  }
  for (const s of steps) {
    const row = document.createElement('div');
    row.className = 'rd-step ' + (PLAN_CLS[s.status] || 'ps-pend');
    row.innerHTML = '<span class="rs-ico"></span><span class="rs-t"></span>';
    row.querySelector('.rs-ico').textContent = PLAN_ICON[s.status] || '○';
    row.querySelector('.rs-t').textContent = s.title || '';
    box.appendChild(row);
  }
}

/** update_plan 的清单：只显示当前会话的最新一份 */
export function dockShowPlan(steps, convId) {
  if (convId != null && _planConv != null && convId !== _planConv) _plan = [];
  _planConv = convId != null ? convId : _planConv;
  _plan = Array.isArray(steps) ? steps.slice() : [];
  renderPlan();
}

export function dockResetPlan(convId) {
  _planConv = convId != null ? convId : null;
  _plan = [];
  renderPlan();
}

/** 换会话时清空面板：上一个会话的命令不该出现在新会话里 */
export function dockClear(convId) {
  _lines = [];
  _cards = [];
  for (const box of ['rdCmds']) {
    const b = el(box);
    if (b) b.innerHTML = '<div class="rd-empty">还没有命令</div>';
  }
  syncCount();
  dockResetPlan(convId);
}