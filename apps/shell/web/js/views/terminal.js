/* ===== 终端视图：复用 state.ws 连接，加载 xterm.js 渲染交互式终端 ===== */
import { state } from '../state.js';

let term = null;
let termId = null;
let fitEl = null;

// WebSocket 就绪时发送（等连接建立）
function send(obj){
  if(state.ws && state.ws.readyState===1){ state.ws.send(JSON.stringify(obj)); return true; }
  return false;
}

// 根据容器尺寸估算 xterm 行列数
function fit(){
  if(!term||!fitEl) return;
  const w = fitEl.clientWidth, h = fitEl.clientHeight;
  if(!w||!h) return;
  const cols = Math.max(20, Math.floor(w / 9));
  const rows = Math.max(5, Math.floor(h / 18));
  term.resize(cols, rows);
}

function openSession(){
  if(!send({ type:'term_open', shell:'/bin/bash' })){
    setStatus('连接断开','err');
    setTimeout(openSession, 1500);
  }
}

function setStatus(t, cls){
  const el = document.getElementById('termStatus');
  if(el){ el.textContent = t; el.className = 'termstatus ' + (cls||''); }
}

// 处理来自 ws.js 转发的 term_* 消息
export function handleTermMessage(m){
  if(m.type==='term_opened'){
    termId = m.id;
    setStatus('已连接','live');
    term.focus();
  } else if(m.type==='term_out'){
    if(term) term.write(m.data);
  } else if(m.type==='term_close'){
    setStatus(m.err ? ('已断开: '+m.err) : '会话已结束','err');
    termId = null;
  }
}

export function initTerminal(){
  fitEl = document.getElementById('termHost');
  if(!fitEl || typeof window.Terminal === 'undefined') return;
  window.__zhxTermHandler = handleTermMessage;

  // 首次进入视图时才创建 xterm 实例
  const host = document.getElementById('termHost');
  if(!term && host){
    term = new window.Terminal({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: 'Menlo, Consolas, "Courier New", monospace',
      theme: { background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff' },
      convertEol: false,
    });
    term.open(host);
    term.onData(data => { if(termId) send({ type:'term_input', id:termId, data }); });
    window.addEventListener('resize', fit);
    // 打开终端会话
    openSession();
  }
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
    termId=null;
    v.classList.remove('active');
  }
}

// 由 main.js 在 DOMContentLoaded 后调用，绑定按钮
export function bindTerm(){
  const t=document.getElementById('btnTermToggle');
  if(t)t.onclick=()=>{ if(toggleTermOverlay())initTerminal(); };
  const c=document.getElementById('termClose');
  if(c)c.onclick=()=>{ if(termId) send({ type:'term_close', id:termId }); termId=null; toggleTermOverlay(); };
}