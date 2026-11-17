/* ===== WebSocket 连接 + 消息分发 + 弱网队列 + 审批 ===== */
import { state, els } from './state.js';
import { openModal, closeModal } from './modal.js';
import { addPlan, addAsst, addTool, addToolCall, addErr, showThinking, hideThinking, endRun, renderMarkdown, setStat, scroll, showPlan, resetPlanCard } from './views/chat.js';
import { renderNotifs } from './views/notif.js';
import { loadTasks, renderTasks } from './views/tasks.js';
import { esc, modelName } from './utils.js';
import { renderGroupAvatars } from './views/conv.js';

/* ===== 连接横幅：延迟显示，避免短暂抖动闪红条 ===== */
let connbarTimer = null;
function showConnbarSoon(delay){
  if (connbarTimer) return;
  connbarTimer = setTimeout(() => {
    connbarTimer = null;
    setStat('重连中','err');
    els.connbar.classList.add('show');
  }, delay || 1500);
}
function hideConnbar(){
  if (connbarTimer) { clearTimeout(connbarTimer); connbarTimer = null; }
  els.connbar.classList.remove('show');
}

/* ===== 重连 ===== */
function scheduleReconnect(delay){
  clearTimeout(state.rcTimer);
  state.rcTimer=setTimeout(connect,delay||800);
}

/* ===== 弱网待发队列 ===== */
export function saveQueue(){try{localStorage.setItem('nova_pq',JSON.stringify(state.pendingQueue))}catch{}}

export function enqueue(payload){
  state.pendingQueue.push(payload);saveQueue();
  setStat('离线，已加入待发队列','err');els.connbar.classList.add('show');
  clearTimeout(connbarTimer);connbarTimer=null; // 真离线要立刻显示，取消延迟计时器
  scheduleReconnect(300);
}

function flushQueue(){
  if(!state.pendingQueue.length)return;
  if(!state.ws||state.ws.readyState!==1){scheduleReconnect(300);return;}
  const q=state.pendingQueue.slice();state.pendingQueue=[];saveQueue();
  q.forEach(p=>{try{state.ws.send(JSON.stringify(p))}catch{}});
}

/* ===== 审批 ===== */
function showApproval(m){
  state.approvalId=m.id;
  const label=m.command?'危险命令':'任务内容';
  openModal('⚠️ 需要审批',
    '<div class="apprbox"><div class="ab" style="flex:0 0 auto;min-width:150px"><div class="abl">命中规则</div><span class="appr-key">'+esc(m.reason)+'</span></div></div>'+
    '<div class="mfield"><label>'+label+'</label></div><div class="appr-prompt">'+esc(m.prompt)+'</div>',
    '<button class="btn-danger" id="apprDeny">拒绝</button>'+
    '<button class="btn" id="apprOnce">仅本次</button>'+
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

function ensureAssistant(model){
  if(state.cur)return;
  state.cur=addAsst('',{model:model||state.currentModel});
  const cursor=document.createElement('span');cursor.className='cursor';
  state.cur.querySelector('.at').after(cursor);
}

/* ===== 编排模式：把 phase 事件接入聊天进度与完成状态 ===== */
function handleOrchestrate(m){
  if(m.phase==='start'){
    if(m.convId)state.currentConv=m.convId;
    state.running=true;state.multiMode=false;state.openBubbles={};
    state.cur=null;state.asstBuf='';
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
    state.cur.querySelector('.at').textContent=state.asstBuf;scroll();return;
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
  state.ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws?token='+window.NOVA_TOKEN);
  state.ws.onopen=()=>{
    clearTimeout(connbarTimer);connbarTimer=null; // 连上了：撤掉待显示的横幅
    state.lastPongAt=Date.now(); // 新连接重置心跳时基，避免旧时基触发误判
    setStat('已连接','live');els.connbar.classList.remove('show');flushQueue();
    try{state.ws.send(JSON.stringify({type:'running'}));}catch{};
    // 断线重连：带水位请求补发。只有当前会话在跑（或本页有 seq 水位）才需要，
    // 拿到 resume_done 后由它决定「续上」还是「补不齐 → 提示刷新」。
    if(state.currentConv && state.seqByConv[state.currentConv]!=null){
      state.reconnecting=true;
      try{state.ws.send(JSON.stringify({type:'resume',convId:state.currentConv,lastSeq:state.seqByConv[state.currentConv],epoch:state.replayEpoch}));}catch{}
      // 补发超时兜底：服务端老版本不认 resume（不会回 resume_done），
      // 5s 后降级成旧的「连接中断」提示，不能让界面永远停在假运行中。
      clearTimeout(state.resumeTimer);
      state.resumeTimer=setTimeout(()=>{
        if(state.reconnecting){state.reconnecting=false;if(state.running)endRun(false);}
      },5000);
    }else{
      state.reconnecting=false;
    }
  };
  state.ws.onclose=()=>{
    // 短暂断连（心跳抖动/切标签页/反代空闲回收）通常 800ms 内就重连上。
    // 横幅延迟 1.5s 再显示，连上了就在 onopen 撤销 —— 不再满屏闪红条。
    showConnbarSoon(1500);
    // 断线 ≠ 任务失败：标 reconnecting，等重连补发后再决定。任务在服务端继续跑落库。
    // 只有补发超时/补不齐才降级成「连接中断」提示（见 onopen 的 resumeTimer）。
    if(state.running)state.reconnecting=true;
    else{ state.cur=null; state.asstBuf=''; } // 空闲断线：只标重连，不造「连接中断」空气泡
    scheduleReconnect();
  };
  state.ws.onerror=()=>{try{state.ws.close()}catch{}};
  state.ws.onmessage=e=>{
    const m=JSON.parse(e.data);
    if(m.type==='pong'){state.lastPongAt=Date.now();return;}
    // 断线重放水位：所有带 seq 的消息（含补发的）都推进本会话水位与 epoch。
    if(m.seq!=null&&m.convId){
      if(!(m.convId in state.seqByConv)||m.seq>state.seqByConv[m.convId])state.seqByConv[m.convId]=m.seq;
      if(m.epoch)state.replayEpoch=m.epoch;
    }
    // 补发结束：正常续上；补不齐（缓冲被淘汰或服务重启且无历史）则提示刷新。
    if(m.type==='resume_done'){
      clearTimeout(state.resumeTimer);
      if(state.reconnecting){
        state.reconnecting=false;
        if(m.epoch&&state.replayEpoch!==m.epoch)state.replayEpoch=m.epoch;
        // truncated=缓冲有洞：增量不可信，老实提示用户刷新重拉历史，别拼出半截答案。
        if(m.truncated&&state.running){addErr('连接中断较久，部分过程已丢失，请刷新页面查看完整结果。');endRun(false);}
      }
      return;
    }
    if(m.type==='orchestrate'){handleOrchestrate(m);return;}
    if(m.type==='plan'){addPlan(m.text);return;}
    if(m.type==='approval'){showApproval(m);return;}
    if(m.type==='askUser'){showAskUser(m);return;}
    if(m.type==='planUpdate'){showPlan(m.steps,m.convId);return;}
    if(m.type && m.type.startsWith('term_')){ if(window.__novaTermHandler) window.__novaTermHandler(m); return; }
    if(m.type==='start'){
      state.running=true;
      state.multiMode=(m.mode==='discuss'||m.mode==='relay');
      state.openBubbles={};
      if(!state.multiMode){
        state.asstBuf='';state.cur=null;
      }
      if(m.convId)state.currentConv=m.convId;
      if(m.convId&&!state.runningTasks.find(t=>t.convId===m.convId)){
        state.runningTasks.push({convId:m.convId,model:m.model||m.agents||'codex',type:m.mode,prompt:'',startedAt:Date.now()});
        updateRunBadge();
      }
      els.send.innerHTML='…';setStat(state.multiMode?'群聊进行中':'运行中','busy');
    }else if(m.type==='delta'){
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
        b.buf+=bt;b.at.textContent=b.buf;scroll();
      }else{
        ensureAssistant(m.model);
        state.asstBuf+=m.text;
        const at=state.cur.querySelector('.at');at.textContent=state.asstBuf;scroll();
      }
    }else if(m.type==='assistant_flush'){
      if(state.cur){
        state.cur.querySelectorAll('.cursor').forEach(x=>x.remove());
        const at=state.cur.querySelector('.at');
        if(at)renderMarkdown(at);
      }
      state.cur=null;state.asstBuf='';
    }else if(m.type==='agent_done'){
      const b=state.openBubbles[m.model];
      if(b){
        try{
          if(m.silentSkip&&m.skipped){b.el.remove();} // 补充轮的 skip（无补充）不显示占位气泡；有内容则保留
          else if(m.skipped){b.at.textContent='（该 agent 选择不参与）';b.el.classList.add('skipb');}
          else if(m.rc!==0&&!b.buf){b.at.textContent='（节点离线，未参与）';b.el.classList.add('skipb');}
          else{b.at.textContent+=(b.buf?'\n':'')+'─ 完成 ('+m.elapsed+'s,'+(m.rc===0?'成功':'失败')+') ─';}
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
    }else if(m.type==='tool'){
      if(m.taskId)return; // 后台任务的工具消息，不污染当前聊天
      hideThinking();
      addTool(m.text);
    }else if(m.type==='tool_call'){
      if(m.taskId)return;
      hideThinking();
      addToolCall(m);
    }else if(m.type==='error'){
      hideThinking();
      addErr(m.text);
    }else if(m.type==='notify'){
      state.notifs.unshift(m.notif);renderNotifs();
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
      if(state.approvalId){state.approvalId=null;closeModal();}
      endRun(true,m);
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
    // 用 < 而非 <=：pong 恰在 t0 同一毫秒回来(lastPongAt===t0)也算收到，不误杀。
    setTimeout(()=>{try{if(state.lastPongAt<t0)state.ws.close()}catch{}},5000);
  });
}
