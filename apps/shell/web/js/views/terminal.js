/* ===== 终端视图：复用 state.ws 连接，加载 xterm.js 渲染交互式终端 ===== */
/* 附件：本地文件 → 服务端磁盘 → 绝对路径写进命令行。
   终端里没有「附件」这种对象，命令行的世界只有路径。所以做法是：
   把文件传上去，拿到服务端磁盘的绝对路径（接口顺带给了按平台转义好的引号形式），
   再把这段路径打进 pty——紧接着就能 cat / less / 或者交给终端里跑着的 CLI。 */

import { state } from '../state.js';
import { api } from '../api.js';

let term = null;
let termId = null;
let fitEl = null;
let opening = false;
let openTimer = null;

// WebSocket 就绪时发送（等连接建立）
function send(obj){
  if(state.ws && state.ws.readyState===1){ state.ws.send(JSON.stringify(obj)); return true; }
  return false;
}

// 根据容器尺寸计算 xterm 行列数
// 字符宽高实测：以前写死 9px / 18px，不同字号/字体下不是留白就是折行。
let fitRaf = 0;
let metrics = null;   // { fs, w, h }

function measure(fs) {
  if (metrics && metrics.fs === fs) return metrics;
  const fam = 'Menlo, Consolas, "Courier New", monospace';
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = fs + 'px ' + fam;
  const w = ctx.measureText('MMMMMMMMMMMMMMMMMMMM').width / 20;
  metrics = { fs, w: w || fs * 0.6, h: Math.round(fs * 1.32) };
  return metrics;
}

function fit(){
  if(!term||!fitEl) return;
  const w = fitEl.clientWidth, h = fitEl.clientHeight;
  if(!w||!h) return;
  const fs = (term.options && term.options.fontSize) || 14;
  const m = measure(fs);
  const cols = Math.max(20, Math.floor(w / m.w));
  const rows = Math.max(5, Math.floor(h / m.h));
  if (cols === term.cols && rows === term.rows) return;
  try { term.resize(cols, rows); } catch (e) { /* 容器还没布局完 */ }
}

// 抽屉拖动 / 侧栏拖动都不触发 window.resize，必须盯容器本身
function fitSoon(){
  if (fitRaf) return;
  fitRaf = requestAnimationFrame(() => { fitRaf = 0; fit(); });
}

function openSession(){
  const view=document.getElementById('viewTerm');
  if(termId||opening||!view||!view.classList.contains('active'))return;
  opening=true;
  setStatus('连接中');
  // shell 由服务端按操作系统选择，Windows 不再硬编码 /bin/bash
  if(!send({ type:'term_open' })){
    opening=false;
    setStatus('连接断开','err');
    clearTimeout(openTimer);
    openTimer=setTimeout(()=>{openTimer=null;openSession();},1500);
  }
}

function cancelPendingOpen(){
  clearTimeout(openTimer);openTimer=null;opening=false;
}

function setStatus(t, cls){
  const el = document.getElementById('termStatus');
  if(el){ el.textContent = t; el.className = 'termstatus ' + (cls||''); }
}

// 处理来自 ws.js 转发的 term_* 消息
export function handleTermMessage(m){
  if(m.type==='term_opened'){
    cancelPendingOpen();
    termId = m.id;
    setStatus('已连接','live');
    if(term)term.focus();
    if(pendingInsert.length) flushPendingInsert();
  } else if(m.type==='term_out'){
    if(term&&m.id===termId)term.write(m.data);
  } else if(m.type==='term_close'){
    // 忽略上一个会话迟到的关闭事件，避免误清新会话
    if(m.id&&termId&&m.id!==termId)return;
    cancelPendingOpen();
    setStatus(m.err ? ('已断开: '+m.err) : '会话已结束','err');
    termId = null;
  }
}

export function initTerminal(){
  fitEl = document.getElementById('termHost');
  if(!fitEl)return;
  window.__novaTermHandler = handleTermMessage;
  if(typeof window.Terminal === 'undefined'){setStatus('终端组件加载失败','err');return;}

  // 首次进入视图时才创建 xterm 实例
  const host = document.getElementById('termHost');
  if(!term && host){
    term = new window.Terminal({
      cursorBlink: true,
      fontSize: 14,
      // 末尾补中文等宽字体：cmd/git 的中文输出靠 fallback 渲染，
      // 不给 CJK 字体时某些机器会落到比例字体，宽字符对不齐格子。
      fontFamily: 'Menlo, Consolas, "Cascadia Mono", "Microsoft YaHei Mono", "Sarasa Mono SC", "Microsoft YaHei", "Courier New", monospace',
      lineHeight: 1.32,
      theme: { background: '#0d1117', foreground: '#e6edf3', cursor: '#2ed3ab', selectionBackground: '#1f6feb55' },
      convertEol: false,
    });
    term.open(host);
    term.onData(data => { if(termId) send({ type:'term_input', id:termId, data }); });
    window.addEventListener('resize', fitSoon);
    if (window.ResizeObserver) {
      new ResizeObserver(fitSoon).observe(host);
    }
  }
  // 首次及每次重开都确保有会话；仅隐藏抽屉时保留原会话
  if(!termId)openSession();
  // 每次进入视图都 fit 一次
  setTimeout(fit, 50);
}

/* ===== 终端附件上传 ===== */

const MAX_UP = 40 * 1024 * 1024;   // 与服务端 media.js 的上限保持一致
let flashTimer = null;
let pendingInsert = [];            // 终端还没连上时先攒着，连上再补写
let uploading = 0;

function flash(text, cls = '', ms = 3200) {
  setStatus(text, cls);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { if (termId) setStatus('已连接', 'live'); }, ms);
}

function readB64(file) {
  return new Promise((ok, no) => {
    const fr = new FileReader();
    fr.onload = () => ok(String(fr.result || '').split(',')[1] || '');
    fr.onerror = () => no(new Error('本地读取失败'));
    fr.readAsDataURL(file);
  });
}

function typeIntoPty(text) {
  if (termId && send({ type: 'term_input', id: termId, data: text })) return true;
  pendingInsert.push(text);
  return false;
}

function flushPendingInsert() {
  while (pendingInsert.length && termId) {
    if (!send({ type: 'term_input', id: termId, data: pendingInsert.shift() })) break;
  }
  if (term) term.focus();
}

// files: FileList / File[]
async function uploadToTerm(files) {
  const list = Array.from(files || []).filter(f => f && f.name);
  if (!list.length) return;
  if (!termId) { flash('终端未连接，先等它连上', 'err'); }
  uploading += list.length;

  const paths = [];
  let tooBig = 0, failed = 0;
  for (const f of list) {
    if (f.size > MAX_UP) { tooBig++; continue; }
    try {
      const b64 = await readB64(f);
      const r = await api.upload(f.name, b64, f.type || 'application/octet-stream');
      const p = r && (r.shellPath || r.path);
      if (p) paths.push(p); else failed++;
    } catch (e) { failed++; }
  }

  if (paths.length) {
    // 多个文件用空格隔开，末尾留一个空格——用户接着敲参数就行，不用自己补
    typeIntoPty(paths.join(' ') + ' ');
    flash('已写入 ' + paths.length + ' 个路径', 'live');
  }
  if (tooBig) flash(tooBig + ' 个文件超过 40MB', 'err');
  else if (failed && !paths.length) flash('上传失败，看下服务端日志', 'err');

  uploading = Math.max(0, uploading - list.length);
}

// 拖文件到终端：整块覆盖提示
let dragDepth = 0;
function setDropHint(on) {
  const dock = document.getElementById('viewTerm');
  const mask = document.getElementById('termDrop');
  if (mask) mask.classList.toggle('on', on);
  if (dock) dock.classList.toggle('dropping', on);
}

function bindDrop() {
  const dock = document.getElementById('viewTerm');
  if (!dock || dock.dataset.dropBound) return;
  dock.dataset.dropBound = '1';

  // 聊天区在 window 上挂了「整页可落」的遮罩，终端这里必须把事件吞掉，
  // 否则拖到终端时整页会一起变灰、文案还说「交给 Nova」，落点就不明确了。
  const hasFiles = e => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types && Array.from(dt.types).indexOf('Files') >= 0) return true;
    return !!(dt.files && dt.files.length);
  };

  dock.addEventListener('dragenter', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth++;
    setDropHint(true);
  });
  dock.addEventListener('dragover', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  });
  dock.addEventListener('dragleave', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) setDropHint(false);
  });
  dock.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    setDropHint(false);
    uploadToTerm(e.dataTransfer && e.dataTransfer.files);
  });
}

// 截图直接 Ctrl+V：xterm 只吃文本，带文件的粘贴在捕获阶段拦下来
function bindPaste() {
  const host = document.getElementById('termHost');
  if (!host || host.dataset.pasteBound) return;
  host.dataset.pasteBound = '1';
  host.addEventListener('paste', e => {
    const cd = e.clipboardData;
    if (!cd || !cd.files || !cd.files.length) return;   // 纯文本交给 xterm
    e.preventDefault();
    e.stopPropagation();
    uploadToTerm(cd.files);
  }, true);
}

function bindAttachButton() {
  const btn = document.getElementById('termAttach');
  const inp = document.getElementById('termFileInput');
  if (!btn || !inp) return;
  btn.onclick = () => { inp.value = ''; inp.click(); };
  inp.onchange = () => { uploadToTerm(inp.files); };
}

/* ===== 终端：聊天内抽屉显隐（不再占用主视图） ===== */

// 显隐终端抽屉，返回 true=现在可见
export function toggleTermOverlay(){
  const v=document.getElementById('viewTerm');
  if(!v)return false;
  v.classList.toggle('active');
  return v.classList.contains('active');
}

// 关闭终端抽屉
export function closeTermOverlay(){
  const v=document.getElementById('viewTerm');
  if(v&&v.classList.contains('active')){
    if(termId) send({ type:'term_close', id:termId });
    termId=null;cancelPendingOpen();
    v.classList.remove('active');
  }
}

// 由 main.js 在 DOMContentLoaded 后调用，绑定按钮
export function bindTerm(){
  const t=document.getElementById('btnTermToggle');
  if(t)t.onclick=()=>{ if(toggleTermOverlay())initTerminal(); };
  const c=document.getElementById('termClose');
  if(c)c.onclick=closeTermOverlay;
  bindDrop();
  bindPaste();
  bindAttachButton();
}