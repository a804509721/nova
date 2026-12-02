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
let _diffs = [];               // 本轮改动清单（结构化：{path, code}）

const PLAN_ICON = { pending: '○', in_progress: '◐', completed: '✓' };
const PLAN_CLS = { pending: 'ps-pend', in_progress: 'ps-run', completed: 'ps-done' };

/* 参数里「哪一栏才是人想看的那一句」。模型吐的 arguments 是完整 JSON，
   原样贴出来就是 `{"command":"cd /work && pyt…` —— 前缀占掉一半宽度，
   截断后既看不出是什么命令，也看不出在哪个路径。取一个字段就够了。 */
const ARG_KEY = {
  terminal: 'command', shell: 'command', run_command: 'command', bash: 'command',
  read_file: 'path', write_file: 'path', patch_file: 'path', list_directory: 'path',
  view_image: 'path', screenshot: 'path', open_file: 'path',
  search_files: 'pattern', grep: 'pattern',
  web_fetch: 'url', extract_urls: 'url', web_search: 'query',
  delegate_task: 'task', chat_search: 'query', remember: 'fact',
};

/* 参数里的长绝对路径（形如 /a/b/c/shots/x.png）
   在 328px 里会折成两三行，而真正有信息量的是最后的文件名。
   中间省略保尾部：…/shots/x.png。只处理明显是路径的片段，命令本身不动。 */
function tidyArgs(text) {
  // 家目录前缀折叠成 ~：同一条命令里 5 次出现同一个根路径，纯占宽度
  const s0 = String(text || '')
    .replace(/\/home\/[^\s\/]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, '~');
  return s0.replace(/(?:~|\/|\b[A-Za-z]:[\\/])[^\s"'|;]+/g, (m) => {
    if (m.length <= 28) return m;
    const parts = m.split(/[\\/]/).filter(Boolean);
    if (parts.length < 3) return m;
    return '…/' + parts.slice(-2).join('/');
  });
}

function prettyArgs(tool, raw) {
  if (raw == null) return '';
  let obj = raw;
  // 有的路径把 arguments 存成了「JSON 的 JSON」（历史回放里见过），剥壳剥到底
  for (let i = 0; i < 4 && typeof obj === 'string'; i++) {
    const s = obj.replace(/\s+/g, ' ').trim();
    if (!s) return '';
    if (s[0] !== '{' && s[0] !== '[' && s[0] !== '"') return s;   // 不是 JSON 就原样
    try {
      obj = JSON.parse(s);
    } catch {
      // 历史回放里的 arguments 会被截断成 `{"command":"cd /… && pyt`，
      // JSON.parse 必然失败。这时候把首字段的值抠出来，比贴原始 JSON 强。
      const m = s.match(/^\{\s*"[^"]+"\s*:\s*"([\s\S]*)$/);
      if (!m) return s;
      return m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (!obj || typeof obj !== 'object') return String(obj);
  if (Array.isArray(obj.steps)) return obj.steps.length + ' 步';   // update_plan
  const key = ARG_KEY[tool];
  if (key && typeof obj[key] === 'string' && obj[key].trim()) return obj[key];
  // 兜底：第一个非空字符串值，比整串 JSON 有用
  const first = Object.values(obj).find(v => typeof v === 'string' && v.trim());
  return first || JSON.stringify(obj);
}

/** 空态只留卡头：一块什么都没有的白板比没有面板更碍眼 */
function markCards() {
  const plan = document.querySelector('.rd-card-plan');
  const planEmpty = !(_plan && _plan.length);
  if (plan) plan.classList.toggle('is-empty', planEmpty);
  const cmd = document.querySelector('.rd-card-cmd');
  const cmdEmpty = _lines.length === 0 && _cards.length === 0;
  if (cmd) cmd.classList.toggle('is-empty', cmdEmpty);
  const diff = document.querySelector('.rd-card-diff');
  const diffEmpty = _diffs.length === 0;
  if (diff) diff.classList.toggle('is-empty', diffEmpty);
  markIdle(planEmpty && cmdEmpty && diffEmpty);
}

/** 三块全空：整列收成一条提示，别再摆三张 0 卡占满右栏 */
function markIdle(allEmpty) {
  // 类加在 .rdcol 上而不是 .rdscroll：改动卡落在 .rdscroll 外面（与它同级），
  // 挂在 .rdscroll 上管不到它，三块全空时仍会露一张空卡头。
  const col = document.getElementById('runDock');
  const box = document.querySelector('.rdscroll');
  if (!col) return;
  col.classList.toggle('rd-idle', allEmpty);
  const bar = document.querySelector('.rd-idle-bar');
  if (allEmpty) {
    if (bar) return;
    const d = document.createElement('div');
    d.className = 'rd-idle-bar';
    d.innerHTML = '<b>本轮暂无计划、命令与改动</b><span>有进展会实时出现在这里</span>';
    (box || col).prepend(d);
  } else if (bar) {
    bar.remove();
  }
}

/* ---------------- 改动区 ---------------- */

/* 「改了哪些文件」是结论，不是过程——但它是一张几十行的表格，塞进正文一屏就没了。
   右栏按行列：一行一个文件，状态用 M/A/D 单字符标。

   路径太长：328px 放不下一整条深层路径，
   中间截断会丢掉最有信息量的尾部文件名，所以保留末尾两段（目录名/文件名）。 */
function shortPath(p) {
  const parts = String(p || '').split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return '…/' + parts.slice(-2).join('/');
}

export function dockDiff(list, files) {
  _diffs = Array.isArray(list) ? list.slice() : [];
  const box = el('rdDiff');
  const cnt = el('rdDiffCount');
  if (cnt) cnt.textContent = String(_diffs.length || files || 0);
  if (!box) return;
  box.innerHTML = '';
  if (!_diffs.length) {
    const d = document.createElement('div');
    d.className = 'rd-empty';
    d.textContent = '这一轮没有改动文件';
    box.appendChild(d);
    markCards();
    return;
  }
  for (const f of _diffs) {
    const row = document.createElement('div');
    row.className = 'rd-file';
    // git status 里未跟踪文件是 '??'，直接显示会变成两个问号（2026-11-19 截图里的「??」）。
    // 统一映射成人能读的一个字，颜色跟着语义走。
    const raw = String(f.code || 'M').toUpperCase();
    const CODE = { '??': ['A', '新'], 'A': ['A', '新'], 'M': ['M', '改'], 'D': ['D', '删'], 'R': ['R', '移'], 'C': ['A', '增'] };
    const [cls, label] = CODE[raw] || ['M', '改'];
    row.className = 'rd-file c-' + cls;
    row.innerHTML = '<span class="rf-code c-' + cls + '"></span><span class="rf-p"></span>';
    row.querySelector('.rf-code').textContent = label;
    row.querySelector('.rf-p').textContent = shortPath(f.path);
    row.title = f.path;
    box.appendChild(row);
  }
  markCards();
}

export function dockClearDiff() {
  _diffs = [];
  const box = el('rdDiff');
  if (box) box.innerHTML = '<div class="rd-empty">这一轮没有改动文件</div>';
  const cnt = el('rdDiffCount');
  if (cnt) cnt.textContent = '0';
  markCards();
}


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
  // 立绘站在主内容区右下角：右栏一开一合，可站区域变窄变宽，通知她重算贴边位置
  try { window.dispatchEvent(new CustomEvent('nova:dock', { detail: { open: !!on } })); } catch {}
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
    markCards();
    return;
  }
  for (const line of _lines) box.appendChild(line.node);
  for (const card of _cards) box.appendChild(card.node);
  syncCount();
  markCards();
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
  markCards();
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
    const a = tidyArgs(prettyArgs(tc.tool, tc.args)).replace(/\s+/g, ' ').trim();
    args.textContent = a || (running ? '执行中…' : '');
    args.title = String(tc.args == null ? '' : tc.args).slice(0, 400);
  }
  const st = card.node.querySelector('.rc-st');
  if (st) {
    // 完成态只留一个 ✓：药丸留给「运行中 / 失败」两种需要被注意的状态
    st.className = 'rc-st' + (running || err ? '' : ' ok');
    st.textContent = running ? '运行中' : (err ? '失败' : '✓');
  }
  const out = card.node.querySelector('.rc-out');
  if (out && (tc.output || err)) out.textContent = String(tc.output || '').slice(0, 4000);
  syncCount();
  markCards();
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
    markCards();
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
  markCards();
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

/** 只清命令区：换轮次时用。计划属于「这段对话的进度」，不跟着轮次清。 */
export function dockClearCmds() {
  _lines = [];
  _cards = [];
  const b = el('rdCmds');
  if (b) b.innerHTML = '<div class="rd-empty">还没有命令</div>';
  syncCount();
  markCards();
}

/** 换会话时清空面板：上一个会话的命令/计划不该出现在新会话里 */
export function dockClear(convId) {
  _lines = [];
  _cards = [];
  dockClearDiff();
  for (const box of ['rdCmds']) {
    const b = el(box);
    if (b) b.innerHTML = '<div class="rd-empty">还没有命令</div>';
  }
  syncCount();
  dockResetPlan(convId);
}