/* ===== WebSocket 连接 + 消息分发 + 弱网队列 + 审批 ===== */
import { state, els } from './state.js';
import { openModal, closeModal } from './modal.js';
import { addPlan, addAsst, addTool, addToolCall, addErr, showThinking, hideThinking, setProgressLabel, endRun, renderMarkdown, setStat, scroll, showPlan, resetPlanCard, streamRender, appendStreamSource } from './views/chat.js';
import { dockClearCmds, dockResetPlan, dockDiff } from './views/rundock.js';
import { renderNotifs } from './views/notif.js';
import { loadTasks, renderTasks } from './views/tasks.js';
import { esc, modelName } from './utils.js';
import { renderGroupAvatars } from './views/conv.js';
import { isForeignRun } from './conv-route.js';

/* ===== 进度总线：把「Nova 现在在干什么」抛给界面其它部分 =====
   原来这里除了改 DOM 什么也不外抛，桌面助手只能每 900ms 读 state.running 猜，
   猜不出「刚开始 / 用了什么工具 / 是失败还是跑完」，也对不上准确时刻。
   这里只负责在关键节点打一声，演成什么样由订阅方决定（assistant.js）。
   事件名沿用已有的 nova-assistant-* 命名，别再造一套。 */
function bus(name, detail){
  try{ window.dispatchEvent(new CustomEvent('nova-assistant-'+name,{detail:detail||{}})); }catch{}
}

/* ===== 连接横幅：延迟显示，避免短暂抖动闪红条 ===== */
let connbarTimer = null;
function showConnbarSoon(delay){
  if (connbarTimer) return;
  connbarTimer = setTimeout(() => {
    connbarTimer = null;
    setStat('重连中','err');els.connbar.classList.add('show');
  }, delay || 1500);
}
function clearConnbarTimer(){
  if (connbarTimer) { clearTimeout(connbarTimer); connbarTimer = null; }
}

/* ===== 重连 ===== */
function scheduleReconnect(delay){
  clearTimeout(state.rcTimer);
  state.rcTimer=setTimeout(()=>{ maybeRefreshToken(); connect(); },delay||800);
}

/* ===== 令牌失配自愈 =====
   症状：工作台重启后页面安静了，回复不出、日志不动，要手动刷新才看得见。
   原因：页面里的 window.NOVA_TOKEN 是**加载那一刻**注入的。服务端若换了令牌
   （换了 NOVA_TOKEN，或旧版本每次启动随机生成），旧页面拿着旧令牌连 WS 一律 401，
   重连循环永远失败，而界面上一个字都不提示。
   做法：重连前顺手取一次首页（无缓存），比对注入的令牌；不一致就 reload 一次。
   - 只在拿到非空令牌且确实不一致时刷新，远端访问（首页注入空串，令牌来自 URL）不会误触发；
   - sessionStorage 记一次，避免服务端异常时刷成死循环。 */
function maybeRefreshToken(){
  if(sessionStorage.getItem('nova_token_reload')==='1')return;
  let cur=null;
  try{cur=fetchTokenFromIndex();}catch{}
  Promise.resolve(cur).then(tok=>{
    if(!tok||!window.NOVA_TOKEN)return;
    if(tok===window.NOVA_TOKEN)return;
    sessionStorage.setItem('nova_token_reload','1');
    location.reload();
  }).catch(()=>{});
}
function fetchTokenFromIndex(){
  return fetch('/',{cache:'no-store'}).then(r=>r.text()).then(html=>{
    const m=html.match(/NOVA_TOKEN='([^']*)'/);
    return m?m[1]:'';
  });
}

/* ===== 弱网待发队列 ===== */
export function saveQueue(){try{localStorage.setItem('nova_pq',JSON.stringify(state.pendingQueue))}catch{}}

export function enqueue(payload){
  state.pendingQueue.push(payload);saveQueue();
  setStat('离线，已加入待发队列','err');els.connbar.classList.add('show');
  clearConnbarTimer(); // 真离线要立刻显示，取消延迟计时器
  scheduleReconnect(300);
}

function flushQueue(){
  if(!state.pendingQueue.length)return;
  if(!state.ws||state.ws.readyState!==1){scheduleReconnect(300);return;}
  const q=state.pendingQueue.slice();state.pendingQueue=[];saveQueue();
  q.forEach(p=>{try{state.ws.send(JSON.stringify(p))}catch{}});
}

/* ===== 审批 ===== */
// 补丁类审批不再把参数糊成一段 JSON：认得出 +/− 行的，直接着色成 diff 卡片，
// 按钮语义随之变成「拒绝改动 / 接受本次」——省掉「读一段文字猜改了什么」这一环。
function approvalDiffHtml(text){
  const t=String(text||'');
  const lines=t.split('\n');
  if(lines.filter(l=>/^[+-][^+-]/.test(l)).length<2) return '';
  const rows=lines.map(l=>{
    const plus=/^\+/.test(l), minus=/^-/.test(l);
    const bg=plus?'#e8fbee':minus?'#fdecec':'#ffffff';
    const fg=plus?'#1a7f37':minus?'#b42318':'#5b6b82';
    return '<div style="background:'+bg+';color:'+fg+';padding:1px 8px;white-space:pre-wrap;word-break:break-all">'+esc(l||' ')+'</div>';
  }).join('');
  return '<div class="apprdiff" style="border:1px solid #e3e8ef;border-radius:6px;overflow:auto;max-height:42vh;font:11px/1.6 ui-monospace,Consolas,monospace">'+rows+'</div>';
}
function showApproval(m){
  state.approvalId=m.id;
  const diff=approvalDiffHtml(m.prompt);
  const label=m.command?'危险命令':(diff?'文件改动':'任务内容');
  openModal(diff?'📝 确认改动':'⚠️ 需要审批',
    '<div class="apprbox"><div class="ab" style="flex:0 0 auto;min-width:150px"><div class="abl">命中规则</div><span class="appr-key">'+esc(m.reason)+'</span></div></div>'+
    '<div class="mfield"><label>'+label+'</label></div>'+(diff||('<div class="appr-prompt">'+esc(m.prompt)+'</div>')),
    '<button class="btn-danger" id="apprDeny">'+(diff?'拒绝改动':'拒绝')+'</button>'+
    '<button class="btn" id="apprOnce">'+(diff?'接受本次':'仅本次')+'</button>'+
    '<button class="btn" id="apprSession">本会话允许</button>'+
    '<button class="btn-primary" id="apprAlways">永久允许</button>');
  const done=(allow,scope)=>{sendApproval(m.id,allow,scope);closeModal()};
  document.getElementById('apprDeny').onclick=()=>done(false,'once');
  document.getElementById('apprOnce').onclick=()=>done(true,'once');
  document.getElementById('apprSession').onclick=()=>done(true,'session');
  document.getElementById('apprAlways').onclick=()=>done(true,'always');
}
function sendApproval(id,allow,scope){if(state.ws&&state.ws.readyState===1)state.ws.send(JSON.stringify({type:'approval_resp',id,allow,scope:scope||'once'}))}

/* ===== ask_user：模型在对话中阻塞式提问 ===== */
function showAskUser(m){
  const opts=(m.options||[]).map(o=>'<button class="btn askopt" data-v="'+esc(o)+'">'+esc(o)+'</button>').join('');
  if(m.secret){
    // 密码类提问：密码框，回答只经内存通道送回内核，不显示、不回显
    // target 是"要连的目标"，让用户知道自己在给谁授权，而不是盲输口令
    const targetLine=m.target?'<div class="asktarget">🎯 '+esc(m.target)+'</div>':'';
    const isCred=m.reason==='credential';
    openModal(isCred?'🔐 需要一次授权':'🔐 Nova 需要凭据',
      (targetLine?'<div class="appr-prompt" style="margin-bottom:8px">'+targetLine+'</div>':'')+
      '<div class="appr-prompt" style="margin-bottom:12px">'+esc(m.question||'')+'</div>'+
      '<input id="askInput" type="password" class="askinput" autocomplete="off" placeholder="输入密码 / 密钥口令（输入不可见，不会写入对话记录）">',
      '<button class="btn" id="askSkip">跳过</button>'+
      '<button class="btn-primary" id="askSubmit">提交</button>');
    const input=document.getElementById('askInput');
    setTimeout(()=>input&&input.focus(),50);
    const done=(answer)=>{
      if(state.ws&&state.ws.readyState===1)state.ws.send(JSON.stringify({type:'askUser_resp',id:m.id,answer:answer}));
      closeModal();
    };
    document.getElementById('askSkip').onclick=()=>done(null);
    document.getElementById('askSubmit').onclick=()=>done(input.value||null);
    input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();done(input.value||null)}};
    return;
  }
  openModal('💬 Nova 有问题要问你',
    '<div class="appr-prompt" style="margin-bottom:12px">'+esc(m.question||'')+'</div>'+
    (opts?'<div class="askopts" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">'+opts+'</div>':'')+
    '<textarea id="askInput" class="askinput" rows="2" placeholder="输入回答，或点上面的选项…（留空提交=跳过）"></textarea>',
    '<button class="btn" id="askSkip">跳过</button>'+
    '<button class="btn-primary" id="askSubmit">回答</button>');
  const input=document.getElementById('askInput');
  setTimeout(()=>input&&input.focus(),50);
  const done=(answer)=>{
    if(state.ws&&state.ws.readyState===1)state.ws.send(JSON.stringify({type:'askUser_resp',id:m.id,answer:answer||null}));
    closeModal();
  };
  document.querySelectorAll('.askopt').forEach(b=>b.onclick=()=>{input.value=b.dataset.v;done(input.value)});
  document.getElementById('askSkip').onclick=()=>done(null);
  document.getElementById('askSubmit').onclick=()=>done(input.value.trim()||null);
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();done(input.value.trim()||null)}};
}

// 句子收尾判定：上一段正文如果停在这些符号上，说明话说完了，可以另起一段；
// 停在普通文字上说明是被工具事件硬切断的，下一段必须接回同一颗气泡。
const SENT_END = /[。！？!?…；;：:）)】\]"'”’\n]\s*$/;

function ensureAssistant(model){
  if(state.cur)return;
  // 续句：上一段 flush 时句子没说完 → 复用它继续写，避免「半句话 + 半句话」两段
  if(state.flushedEl && state.flushedText && !SENT_END.test(state.flushedText)
     && Date.now()-(state.runSegAt||0)<=120000){
    state.cur=state.flushedEl;
    state.asstBuf=state.flushedText;
    state.flushedEl=null;state.flushedText='';
    const c=document.createElement('span');c.className='cursor';
    state.cur.querySelector('.at').after(c);
    return;
  }
  state.flushedEl=null;state.flushedText='';
  // 续段 = 本轮已画过正文 + 中间只隔少量工具 + 距上一段不到 90 秒（同一段话被过程打断）
  const cont = state.runSeg>0 && (state.runToolCount||0)<=3
               && (Date.now()-(state.runSegAt||0))<=90000;
  state.cur=addAsst('',{model:model||state.currentModel, cont});
  state.runSeg=(state.runSeg||0)+1;
  state.runSegAt=Date.now();
  state.runToolCount=0;
  const cursor=document.createElement('span');cursor.className='cursor';
  state.cur.querySelector('.at').after(cursor);
}

/* ===== 编排模式：把 phase 事件接入聊天进度与完成状态 ===== */
function handleOrchestrate(m){
  if(m.phase==='start'){
    // 同 start：不是当前会话的编排不接管界面（只在运行角标里留个记录）
    if(isForeignRun(m,state.currentConv))return;
    if(m.convId)state.currentConv=m.convId;
    state.running=true;state.multiMode=false;state.openBubbles={};
    state.cur=null;state.asstBuf='';state.flushedEl=null;state.flushedText='';
    els.send.innerHTML='…';setStat('编排中','busy');
    if(m.text)addPlan(m.text);
    return;
  }
  if(m.phase==='plan'){
    hideThinking();if(m.text)addPlan(m.text);return;
  }
  if(m.phase==='step_start'){
    hideThinking();
    const who=modelName(state.models,m.doer)||m.doer||'agent';
    addPlan('【第 '+(Number(m.index||0)+1)+' 步】'+who+'：'+(m.task||'执行中'));
    return;
  }
  if(m.phase==='summarize'){
    if(m.text)addPlan(m.text);
    showThinking('正在汇总…');setStat('汇总中','busy');return;
  }
  if(m.phase==='delta'){
    hideThinking();ensureAssistant(state.currentModel);
    state.asstBuf+=m.text||'';
    streamRender(state.cur.querySelector('.at'),state.asstBuf);scroll();return;
  }
  if(m.phase==='error'){
    hideThinking();addErr(m.text||'编排失败');
    endRun(true,{rc:0,mode:'orchestrate',model:state.currentModel});return;
  }
  if(m.phase==='done'){
    endRun(true,{rc:0,mode:'orchestrate',model:state.currentModel});
  }
}

/* ===== 更新群成员（微信群化：会话内即时增减，不重建） ===== */
export function sendGroupMembers(agents){
  if(!state.currentConv){return;}
  if(state.ws&&state.ws.readyState===1){
    state.ws.send(JSON.stringify({type:'update_group',convId:state.currentConv,agents}));
  }
}

/* ===== 停止运行中任务 ===== */
export function sendStop(convId){
  const cid = convId || state.currentConv;
  if(state.ws&&state.ws.readyState===1) state.ws.send(JSON.stringify({type:'stop', convId: cid}));
}

/* ===== 运行中看板（顶栏 ⚡ 角标 + 弹层列表） ===== */
function updateRunBadge(){
  const n=state.runningTasks.length||0;
  if(els.runBadge){els.runBadge.textContent=n>99?'99+':n;els.runBadge.style.display=n?'':'none';}
  if(els.btnRunning){els.btnRunning.classList.toggle('active',!!n);els.btnRunning.title=n?('运行中 '+n+' 个任务'):'运行中任务';}
}
const _typeName={agent:'单个任务',relay:'接力',discuss:'群聊',chat:'对话',task:'后台任务'};
export function showRunning(){
  if(!state.runningTasks.length){openModal('⚡ 运行中','当前没有进行中的任务');return;}
  const rows=state.runningTasks.map(t=>{
    const mlabel=Array.isArray(t.model)?t.model.map(id=>modelName(state.models,id)).join(' + '):modelName(state.models,t.model);
    const tname=_typeName[t.type]||t.type||'';
    return `<div class="runitem">
      <div class="rifirst"><span class="ri-model">${esc(mlabel)}</span><span class="ri-type">${esc(tname)}</span><span class="ri-ela" data-cid="${t.convId}">${Math.round((Date.now()-(t.startedAt||Date.now()))/1000)}s</span></div>
      <div class="ri-prompt">${esc(t.prompt||'(无摘要)')}</div>
      <button class="btn-danger" data-stop="${t.convId}" style="margin-top:8px">⏹ 停止</button>
    </div>`;
  }).join('');
  openModal('⚡ 运行中 ('+state.runningTasks.length+')', rows, '');
  document.querySelectorAll('[data-stop]').forEach(b=>{ b.onclick=()=>sendStop(b.getAttribute('data-stop')); });
  if(state._runTicker)clearInterval(state._runTicker);
  state._runTicker=setInterval(()=>{
    document.querySelectorAll('.ri-ela').forEach(el=>{
      const cid=el.getAttribute('data-cid');
      const t=state.runningTasks.find(x=>x.convId===cid);
      if(t&&t.startedAt)el.textContent=Math.round((Date.now()-t.startedAt)/1000)+'s';
    });
  },1000);
}

/* ===== 连接 ===== */
export function connect(){
  if(state.ws){try{state.ws.onclose=null;state.ws.onerror=null;state.ws.close()}catch{}}
  // 令牌：服务端注入（本机）或配对后存在 localStorage 的设备令牌（手机）
  let _tok=window.NOVA_TOKEN;
  if(!_tok){try{_tok=localStorage.getItem('nova.token')||''}catch{}}
  state.ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws?token='+_tok);
  state.ws.onopen=()=>{
    clearConnbarTimer(); // 连上了：撤掉待显示的横幅
    state.lastPongAt=Date.now(); // 新连接重置心跳时基，避免旧时基触发误判
    setStat('已连接','live');els.connbar.classList.remove('show');flushQueue();
    try{state.ws.send(JSON.stringify({type:'running'}));}catch{};
    // 断线重连：带水位请求补发。拿到 resume_done 后决定「续上」还是「补不齐 → 提示刷新」。
    if(state.currentConv && state.seqByConv[state.currentConv]!=null){
      state.reconnecting=true;
      try{state.ws.send(JSON.stringify({type:'resume',convId:state.currentConv,lastSeq:state.seqByConv[state.currentConv],epoch:state.replayEpoch}));}catch{}
      clearTimeout(state.resumeTimer);
      state.resumeTimer=setTimeout(()=>{
        if(state.reconnecting){state.reconnecting=false;if(state.running)endRun(false);}
      },5000);
    }else{
      state.reconnecting=false;
    }
  };
  state.ws.onclose=(e)=>{
    // 把关闭原因留在控制台：1006=握手失败/网络断，1008=鉴权被拒，1012=服务重启。
    // 之前这里静默重连，出问题只能靠刷新——原因一个字都看不到。
    try{console.warn('[nova] ws 关闭', e&&e.code, e&&e.reason||'(无 reason)', 'wasClean='+(e&&e.wasClean));}catch{}
    // 短暂断连通常 800ms 内就重连上：横幅延迟 1.5s 显示，连上了在 onopen 撤销，
    // 不再满屏闪红条。service 重启(1012)/网络抖动都不再吓人。
    showConnbarSoon(1500);
    // 断线 ≠ 任务失败：等重连补发后再决定。任务在服务端继续跑落库。
    if(state.running)state.reconnecting=true;
    else{ state.cur=null; state.asstBuf=''; state.flushedEl=null; state.flushedText=''; }
    scheduleReconnect();
  };
  state.ws.onerror=()=>{try{state.ws.close()}catch{}};
  state.ws.onmessage=e=>{
    const m=JSON.parse(e.data);
    if(m.type==='pong'){state.lastPongAt=Date.now();return;}
    // 服务端构建版本变了 = 你手里这份前端是旧的（改了样式却不生效的经典原因）。
    // 空闲时直接自刷新；正在跑就等这一轮结束再刷，别把流式输出打断。
    if(m.type==='build'){
      const mine=(document.querySelector('meta[name="nova-build"]')||{}).content||'';
      if(mine&&m.ver&&mine!==m.ver){
        console.warn('[nova] 前端构建版本过期',mine,'→',m.ver, state.running?'（等本轮结束再刷新）':'（自动刷新）');
        if(!state.running){try{location.reload();}catch{}}
        else{state.reloadPending=true;}
      }
      return;
    }
    // 断线重放水位：所有带 seq 的消息（含补发）都推进本会话水位与 epoch。
    if(m.seq!=null&&m.convId){
      if(!(m.convId in state.seqByConv)||m.seq>state.seqByConv[m.convId])state.seqByConv[m.convId]=m.seq;
      if(m.epoch)state.replayEpoch=m.epoch;
    }
    // 补发结束：正常续上；补不齐（缓冲被淘汰）则提示刷新。
    if(m.type==='resume_done'){
      clearTimeout(state.resumeTimer);
      if(state.reconnecting){
        state.reconnecting=false;
        if(m.epoch&&state.replayEpoch!==m.epoch)state.replayEpoch=m.epoch;
        if(m.truncated&&state.running){addErr('连接中断较久，部分过程已丢失，请刷新页面查看完整结果。');endRun(false);bus('run-error',{text:'连接中断，过程已丢失'});}
      }
      return;
    }
    if(m.type==='orchestrate'){handleOrchestrate(m);return;}
    if(m.type==='plan'){
      // 右栏「计划」跟着会话走：别处发起的 run 的计划别写进眼前这段对话
      if(isForeignRun(m,state.currentConv))return;
      addPlan(m.text);return;
    }
    if(m.type==='approval'){showApproval(m);return;}
    if(m.type==='askUser'){showAskUser(m);return;}
    if(m.type==='planUpdate'){showPlan(m.steps,m.convId);return;}
    if(m.type && m.type.startsWith('term_')){ if(window.__novaTermHandler) window.__novaTermHandler(m); return; }
    if(m.type==='start'){
      // 不是眼前这段对话在跑（微信通道 / 别的标签页 / 后台任务）：只更新运行角标，不接管 UI。
      // 之前这里无条件 state.currentConv=m.convId —— 微信发一句，网页里正看的对话就被
      // 切走，随后的 delta 校验通过，对方的回复直接流进你眼前的对话。
      if(isForeignRun(m,state.currentConv)){
        if(!state.runningTasks.find(t=>t.convId===m.convId)){
          state.runningTasks.push({convId:m.convId,model:m.model||m.agents||'codex',type:m.mode,prompt:'',startedAt:Date.now()});
          updateRunBadge();
        }
        return;
      }
      state.running=true;
      state.multiMode=(m.mode==='discuss'||m.mode==='relay');
      state.openBubbles={};
      if(!state.multiMode){
        state.asstBuf='';state.cur=null;state.runSeg=0;state.runSegAt=0;state.runToolCount=0;
        state.flushedEl=null;state.flushedText='';
      }
      const prevConv=state.currentConv;
      if(m.convId)state.currentConv=m.convId;
      // 新的一轮开始：命令清空——面板讲的是「现在在跑什么」，上一轮的命令留着只会误导。
      // 计划**不**清：计划是这段对话的进度，做到第几步属于会话状态，不随轮次归零。
      // 只有换了会话才重置计划。
      try{
        dockClearCmds();
        dockDiff([], 0);                     // 改动跟轮次走：新一轮从空开始
        if(m.convId&&m.convId!==prevConv)dockResetPlan(m.convId);
      }catch{}
      if(m.convId&&!state.runningTasks.find(t=>t.convId===m.convId)){
        state.runningTasks.push({convId:m.convId,model:m.model||m.agents||'codex',type:m.mode,prompt:'',startedAt:Date.now()});
        updateRunBadge();
      }
      els.send.innerHTML='…';setStat(state.multiMode?'群聊进行中':'运行中','busy');
      bus('run-start',{convId:m.convId||state.currentConv,mode:m.mode||'agent',model:m.model||m.agents||''});
    }else if(m.type==='delta'){
      if(m.convId&&m.convId!==state.currentConv)return;  // 别的会话在跑，别把它的输出画到这里
      if(m.taskId){
        // 后台任务实时进度：更新内存并在任务视图即时显示（不碰当前聊天气泡）
        const t=state.tasks.find(x=>x.id===m.taskId);
        if(t)t.resultPreview=(t.resultPreview||'')+m.text;
        if(els.taskList&&els.taskList.offsetParent)renderTasks();
        return;
      }
      hideThinking();
      if(m.mode==='discuss'||m.mode==='relay'){
        let bt=m.text||'';
        // 过滤掉"无需我参与"占位符残留，避免污染真实发言
        bt=bt.replace(/——?\s*无需我参与\s*——?/g,'');
        if(!bt)return;
        let b=state.openBubbles[m.model];
        if(!b){
          const el=addAsst('',{model:m.model,mode:m.mode});
          b={el,at:el.querySelector('.at'),buf:''};state.openBubbles[m.model]=b;
        }
        b.buf+=bt;streamRender(b.at,b.buf);scroll();
      }else{
        ensureAssistant(m.model);
        state.asstBuf+=m.text;
        // 增量渲染：节流 110ms 内只重绘一次，屏幕上看到的是排版后的 markdown 而不是源码
        const at=state.cur.querySelector('.at');streamRender(at,state.asstBuf);scroll();
      }
    }else if(m.type==='assistant_flush'){
      if(m.convId&&m.convId!==state.currentConv)return;
      if(state.cur){
        state.cur.querySelectorAll('.cursor').forEach(x=>x.remove());
        const at=state.cur.querySelector('.at');
        if(at)renderMarkdown(at);
        // 记住这颗气泡：下一段如果是同一句话的后半截，要接回这里
        state.flushedEl=state.cur;state.flushedText=state.asstBuf||'';
      }
      state.cur=null;state.asstBuf='';
    }else if(m.type==='agent_done'){
      const b=state.openBubbles[m.model];
      if(b){
        try{
          if(m.silentSkip&&m.skipped){b.el.remove();} // 补充轮的 skip（无补充）不显示占位气泡；有内容则保留
          else if(m.skipped){b.at.textContent='（该 agent 选择不参与）';b.el.classList.add('skipb');}
          else if(m.rc!==0&&!b.buf){b.at.textContent='（节点离线，未参与）';b.el.classList.add('skipb');}
          else{
            // 以前直接改 textContent：DOM 上是纯文本、SRC WeakMap 里还是旧源码，
            // 之后再 renderMarkdown（切会话回来等）完成标记就被冲掉。
            // 现在把尾巴同步进源码并整段重绘，和历史回放走同一条路径。
            const tail=(b.buf?'\n':'')+'─ 完成 ('+m.elapsed+'s,'+(m.rc===0?'成功':'失败')+') ─';
            appendStreamSource(b.at, tail);
            renderMarkdown(b.at, (b.buf||'')+tail);
          }
        }catch{}
        delete state.openBubbles[m.model];
      }
    }else if(m.type==='thinking'){
      // 推理模型思考中：同一颗气泡原地更新秒数/字数，让用户看到"它在想"而不是卡死
      if(m.convId&&m.convId!==state.currentConv)return;
      const secs=Math.round(m.seconds||0);
      const chars=m.chars||0;
      const label=m.waiting
        ? ('等待模型 '+secs+'s')
        : ('思考中 '+secs+'s'+(chars?(' · '+(chars>999?(chars/1000).toFixed(1)+'k':chars)+' 字'):''));
      if(state.thinkingEl){
        const tl=state.thinkingEl.querySelector('.tl');
        if(tl)tl.textContent=label;
      }else{
        showThinking(label);
      }
      setStat(m.waiting?'等待模型':'思考中','busy');
      bus('thinking',{seconds:secs,chars:chars,waiting:!!m.waiting});
    }else if(m.type==='tool'){
      if(m.convId&&m.convId!==state.currentConv)return;
      if(m.taskId)return; // 后台任务的工具消息，不污染当前聊天
      state.runToolCount=(state.runToolCount||0)+1;
      // 工具密集的长任务：进度气泡原地更新步数，不再每次 hideThinking()。
      // 用户盯着空白正文以为死机——正文区至少得有一行「还在动」。
      setProgressLabel('执行中 · 已 '+state.runToolCount+' 步');
      addTool(m.text);
      bus('tool',{text:m.text||''});
    }else if(m.type==='tool_call'){
      if(m.convId&&m.convId!==state.currentConv)return;
      if(m.taskId)return;
      state.runToolCount=(state.runToolCount||0)+1;
      setProgressLabel('执行中 · 已 '+state.runToolCount+' 步');
      addToolCall(m);
      // 产物落画布后自动弹开预览：用户要 HTML/网页/看板时，不该再让他自己去找画布 tab。
      // save_artifact 的 tool_call 回填(status 非 running)且未报错 → 通知画布打开指定的 id。
      // 只认明确的完成态，避免"开始调用"就切走视图打断正在看的对话。
      try{
        const done = m.status && m.status!=='running' && m.status!=='error' && !m.isError;
        if(done && /save_artifact/i.test(m.tool||'')){
          let args = m.args;
          if(typeof args==='string'){ try{ args=JSON.parse(args); }catch{} }
          const id = (args&&args.id) || (m.output&&String(m.output).match(/id=([A-Za-z0-9_-]+)/)||[])[1];
          if(id) window.dispatchEvent(new CustomEvent('nova-open-artifact',{detail:{id:id, convId:m.convId}}));
        }
      }catch{}
      bus('tool-call',{tool:m.tool||'',status:m.status||'',error:(m.status==='error'||!!m.isError)});
    }else if(m.type==='error'){
      hideThinking();
      addErr(m.text);
      bus('run-error',{text:m.text||''});
    }else if(m.type==='diff'){
      // 改动清单进右栏：正文不再插一张几十行的表（一屏就被它塞满，结论反而看不见）
      if(m.convId&&m.convId!==state.currentConv)return;
      try{ dockDiff(m.list||[], m.files||0); }catch{}
    }else if(m.type==='summary'){
      // 服务端生成的本轮机械小结：过程搬进右栏后，正文靠它收尾
      if(m.convId&&m.convId!==state.currentConv)return;
      // 成功小结（「本轮完成（x s）：改动 N 个文件…」）陛下明确不要了——结论由我用一句话说。
      // 失败小结照旧显示：事故必须看得见。
      if(/^本轮完成/.test(String(m.text||''))){
        hideThinking();
        return;
      }
      hideThinking();
      const el=addAsst(m.text||'',{model:m.model||'nova-kernel',mode:'summary'});
      const at=el&&el.querySelector('.at');if(at)renderMarkdown(at);
      scroll();
    }else if(m.type==='notify'){
      state.notifs.unshift(m.notif);renderNotifs();
      // 长跑每轮推通知：任务中心开着就立即刷新进度，别等 5 秒轮询
      if(m.notif&&m.notif.type==='longrun')loadTasks();
    }else if(m.type==='chat_msg'){
      // 壳主动落库的系统消息（重启中/重启完成）：当前会话实时可见
      if(m.convId&&m.convId!==state.currentConv)return;
      hideThinking();
      const el=addAsst(m.text||'',{model:m.model,mode:m.mode});
      const at=el.querySelector('.at');if(at)renderMarkdown(at);
      scroll();
    }else if(m.type==='task_queued'){
      loadTasks();
    }else if(m.type==='task_done'){
      loadTasks();
    }else if(m.type==='running_list'){
      state.runningTasks=m.list||[];updateRunBadge();
    }else if(m.type==='group_members'){
      // 群成员已在本端/他端变更：同步当前会话的头像行
      if(m.convId===state.currentConv){
        state.curGroupAgents=m.groupAgents;
        renderGroupAvatars();
      }
    }else if(m.type==='done'){
      if(m.convId){state.runningTasks=state.runningTasks.filter(t=>t.convId!==m.convId);updateRunBadge();}
      // 别的会话收尾：角标清了就完事，别把眼前这轮也 endRun 掉（会把流式气泡提前收口）
      if(isForeignRun(m,state.currentConv))return;
      if(state.reloadPending){state.reloadPending=false;setTimeout(()=>{try{location.reload();}catch{}},800);}
      if(state.approvalId){state.approvalId=null;closeModal();}
      endRun(true,m);
      bus('run-done',{convId:m.convId,rc:Number(m.rc)||0,elapsed:Number(m.elapsed)||0,mode:m.mode||''});
    }
  };
}

/* ===== 心跳 + 前台恢复 ===== */
// 20s 阈值太敏感：Nova 跑任务时后端 execSync(git diff/status) 会短暂卡住事件循环，
// 浏览器切后台还会把 setInterval 节流拖慢 —— pong 一迟到就误判死链、主动断开，
// 于是频繁弹「已断开，重连中」。放宽到 45s，正常 8s 一跳足够，只在真死链时才介入。
const PONG_TIMEOUT = 45000;
const PING_INTERVAL = 8000;
export function initHeartbeat(){
  setInterval(()=>{
    if(!state.ws||state.ws.readyState!==1)return;
    if(Date.now()-state.lastPongAt>PONG_TIMEOUT){try{state.ws.close()}catch{};return;}
    try{state.ws.send(JSON.stringify({type:'ping'}))}catch{}
  },PING_INTERVAL);
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden)return;
    if(!state.ws||state.ws.readyState!==1){state.lastPongAt=Date.now();scheduleReconnect(300);return;}
    // 回前台先把时基拉到当前：后台节流期间定时器不跑，恢复后第一帧拿旧时间戳
    // 会立刻触发 45s 误判。用 t0 同时作时基和探测基准，pong 回来(lastPongAt>t0)即放行。
    const t0=Date.now();
    state.lastPongAt=t0;
    try{state.ws.send(JSON.stringify({type:'ping'}))}catch{try{state.ws.close()}catch{};return;}
    // 探测窗口 1.5s → 5s：后端忙时 pong 会迟到，1.5s 太激进。
    setTimeout(()=>{try{if(state.lastPongAt<t0)state.ws.close()}catch{}},5000);
  });
}
