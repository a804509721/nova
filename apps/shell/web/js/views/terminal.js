/* ===== 终端视图：复用 state.ws 连接，加载 xterm.js 渲染交互式终端 ===== */
import { state } from '../state.js';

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
}