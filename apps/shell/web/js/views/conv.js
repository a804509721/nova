/* ===== 会话列表 + 模型选择器 + 新建会话 ===== */
import { state, els } from '../state.js';
import { esc, statusBadge, fmtTime, modelName, agentAvatar, agentAvatarClass } from '../utils.js';
import { api } from '../api.js';
import { switchView, addAsst, addUser, addToolCall, addErr, setReplaying, setStat, contentToParts, updateImgBtnState, renderMarkdown, showEmptyState, renderRunFail, showPlan, resetPlanCard } from './chat.js';
import { dockClearCmds, dockDiff } from './rundock.js';
import { icon } from '../icons.js';
import { sendGroupMembers } from '../ws.js';
import { pickInitialConv } from '../conv-route.js';

/* ===== 会话列表 ===== */
/* 列表一行只有 ~190px，模型全名（"Nova 内核 (DeepSeek V4.1 Flash)"）会把标题挤成 5 个字。
   只保留首个词，够认即可。 */
function shortModelLabel(s){
  const t=String(s||'').replace(/^💬\s*/,'').trim();
  const head=t.split(/[\s(（·、]/).filter(Boolean)[0]||t;
  return head.slice(0,10);
}
export async function loadConvs(){
// 微信等渠道的会话标题是「微信 · o9cq80xf5a」：渠道前缀做成小标签，
// 剩下的当主标题 —— 否则十行都以"微信 ·"开头，看起来全是同一个会话。
function prettyTitle(title){
  const t = String(title || '未命名会话');
  const m = t.match(/^(微信|飞书|钉钉|Telegram|Slack|Discord)\s*[·:]\s*(.+)$/);
  return m ? { main: m[2], tag: m[1] } : { main: t, tag: null };
}

  const r=await api.conversations();state.convs=await r;
  if(!state.convs.length){els.convList.innerHTML='<div class="empty"><span class="eico">'+icon('chat')+'</span>暂无会话，点上方「新建」开始</div>';return}
  els.convList.innerHTML=state.convs.map(c=>{
    const time=fmtTime(c.updatedAt);
    const isGroup=!!(c.groupAgents&&c.groupAgents.length);
    const mlabel=isGroup
      ?'💬 群聊 · '+c.groupAgents.map(id=>modelName(state.models,id)).join(' + ')
      :modelName(state.models,c.model);
    // 最后一条消息的预览不再渲染：它是原始 markdown 前 28 字（"**结果 1：… `js` 文件数量**"），
    // 截断后读不出含义，还把标题挤成 10 个字。信息留给标题和元信息行。
    // 行首加一枚类型图标：单人 = 气泡，群聊 = 节点，运行中 = 呼吸圆点，一眼分清三类。
    const ico = c.status==='running'
      ? '<span class="ci-live"></span>'
      : (isGroup?icon('network'):icon('chat'));
    // 默认执行器不写进每一行：一列十行全是「NOVA」，等于十份一样的噪音。
    // 只有群聊、以及非默认模型（历史会话里残留的 codex/hermes）才需要这一格。
    const isKernel = /nova|kernel|内核/i.test(String(c.model || mlabel || ''));
    const mtag = isGroup ? '<span class="cgroup">群聊</span>'
      : (isKernel ? '' : '<span class="cmodel">' + esc(shortModelLabel(mlabel)) + '</span>');
    return `<div class="convitem ${isGroup?'group':''} ${c.id===state.currentConv?'active':''}" data-id="${c.id}">
      <span class="ci-ico ${c.status==='running'?'is-run':''}">${ico}</span>
      <div class="ct"><div class="ctitle"><span class="ct-t">${esc(prettyTitle(c.title).main)}</span>${prettyTitle(c.title).tag?`<span class="ct-tag">${esc(prettyTitle(c.title).tag)}</span>`:''}</div>
      <div class="cmeta">${statusBadge(c.status)}${mtag}${(mtag)?'<span class="cm-dot">·</span>':''}<span class="cm-count">${c.messageCount} 条</span><span class="cm-time">${time}</span></div></div>
      <button class="fork" data-fork="${c.id}" title="分支：把这个会话复制成新会话">${icon('git')}</button>
      <button class="del" data-del="${c.id}" title="删除会话">${icon('close')}</button></div>`;
  }).join('');
  els.convList.querySelectorAll('.convitem').forEach(el=>{
    // 按钮里现在是 svg，点到的是 <path> 而不是按钮本身，用 closest 兜住
    el.onclick=e=>{if(e.target.closest('.del')||e.target.closest('.fork'))return;openConv(el.dataset.id)};
  });
  // 会话分支：后端 /api/conversations/:id/fork 一直存在，但前端从来没有入口——
  // README 把它当主推功能写着，界面上却找不到。这里补一个按钮。
  els.convList.querySelectorAll('.fork').forEach(el=>{
    el.onclick=async e=>{e.stopPropagation();
      try{
        const nc=await api.forkConversation(el.dataset.fork);
        if(nc&&nc.id){ await loadConvs(); openConv(nc.id); }
        else addErr('分支失败：后端没有返回新会话');
      }catch(err){ addErr('分支失败：'+((err&&err.message)||err)); }
    };
  });
  els.convList.querySelectorAll('.del').forEach(el=>{
    el.onclick=async e=>{e.stopPropagation();
      await api.delConversation(el.dataset.del);
      if(state.currentConv===el.dataset.del)state.currentConv=null;
      loadConvs();
    };
  });
}

export async function openConv(id){
  state.currentConv=id;
  state.msgSeq=0;
  // 记住这次打开的会话：刷新后回到原地，而不是被「更新更频繁」的会话顶走
  try{localStorage.setItem('nova_last_conv',id)}catch{}
  const r=await api.conversation(id);const c=await r;
  if(!c||!c.id){addErr('会话不存在或已删除');return}
  els.msgs.innerHTML='';
  // 运行面板跟会话走：命令区清空（那是上一段对话在跑什么），
  // 计划从会话元数据恢复 —— 刷新页面 / 切走再回来，进度都还在。
  try{ dockClearCmds(); }catch{}
  try{
    if(Array.isArray(c.plan)&&c.plan.length) showPlan(c.plan,c.id);
    else resetPlanCard();
  }catch{}
  if(c.model&&state.models.some(mm=>mm.id===c.model)){
    const mm=state.models.find(x=>x.id===c.model);
    // 恢复会话自己的模型：Nova 内核和远程节点（canAgent=true）都保留；
    // 旧会话里残留的 codex/hermes 已被服务端标成不可派单（canAgent=false），回落内核。
    if(mm&&mm.canAgent&&mm.available!==false){
      state.currentModel=c.model;
    }else{
      if(mm&&mm.available===false)setStat((mm.name||c.model)+' 当前不可用，已改用 Nova 内核；'+(mm.availWhy||''),'err');
      state.currentModel='nova-kernel';
    }
    renderModelSel();
  }
  if(c.groupAgents&&c.groupAgents.length){
    state.curGroupAgents=c.groupAgents;state.curGroupRounds=2;state.groupMode=true;
    const names=c.groupAgents.map(id=>modelName(state.models,id)).join(' + ');
    setStat('群聊：'+names+(c.groupAgents.length<2?'（成员不足）':'（消息全员可见，自主判断谁接）'),'live');
    els.groupBar.style.display='flex';
    renderGroupAvatars();
    renderModelSel(); // 群聊时顶栏显示群聊标记，隐藏单 agent 误导
  }else{state.curGroupAgents=null;state.groupMode=false;setStat('已连接','live');els.groupBar.style.display='none';renderModelSel();}
  // 聊天头标题直接同步（shell-enhance 的定时 refresh 依赖列表 DOM，时序不稳）
  const chTitle=document.getElementById('nxChTitle');
  if(chTitle)chTitle.textContent=c.title||'未命名会话';
  document.getElementById('discussBar')&&(document.getElementById('discussBar').style.display='none');
  // 续段判定：中间只隔少量工具、且相隔不到 90 秒，才算「同一段话被过程打断」。
  // 隔了几十次工具的两段是不同阶段的汇报，各自带头像才看得清进度。
  let prevAsst=false, prevAsstAt=0, procCount=0;
  (c.messages||[]).forEach(m=>{
    if(m.role==='user'){prevAsst=false;procCount=0;addUser(m.content);} // contentToParts 内部兼容 string / 数组 / {text,hasImage}
    else if(m.role==='tool'){
      if(!(m.tool||m.args||m.output))return;
      procCount++;
      // 历史回放：工具调用只进右栏，不在正文里铺进度行（否则翻旧会话满屏都是它）
      setReplaying(true);
      addToolCall({ id: m.tcId || m.id, tool: m.tool, args: m.args, output: m.output, status: m.status || 'done' });
      setReplaying(false);
    }
    else if(m.role==='assistant'&&Number(m.rc)===3){
      // 完成度校验失败的消息：历史回放也要画成失败条，和实时结束时长一个样，
      // 别让它伪装成 Nova 又发了一段正文（刷新前后「内容不一样」的根因）。
      // 原因优先取落库时短的 failReason（= done.reason），没有再退回 content。
      // retry:false —— 刷新后 lastAgentPrompt 已丢，不放点了没反应的假重试按钮。
      renderRunFail({reason:m.failReason||m.content||'',elapsed:m.elapsed,retry:false});
    }
    else if(m.role==='assistant'&&m.mode==='diff'&&Array.isArray(m.diffFiles)&&m.diffFiles.length){
      // 有结构化清单的改动进右栏；老消息没有 diffFiles，就按原样留在正文里（历史不能被吞掉）
      try{ dockDiff(m.diffFiles, m.diffFiles.length); }catch{}
    }
    else if(m.role==='assistant'&&m.mode!=='skip'&&m.content!=='（无文本输出）'){
      // 「本轮完成（37.6s）：执行 2 条命令」这类成功小结是纯噪音，历史里不再回放；
      // 但「本轮未通过……」属于事故，必须留着——事故不能被折叠掉。
      if(m.mode==='summary'&&/^本轮完成/.test(String(m.content||''))) return;
      if(!String(m.content||'').trim()) return;   // 工具前 flush 留下的空壳，别画空气泡
      const p=contentToParts(m.content);
      const at0=Number(m.at)||0;
      const cont=prevAsst && procCount<=3 && at0>0 && prevAsstAt>0 && at0-prevAsstAt<=90000;
      const el=addAsst(p.text,{model:m.model,mode:m.mode,rc:m.rc,elapsed:m.elapsed,cont});
      prevAsst=true;prevAsstAt=at0||Date.now();procCount=0;
      // 历史回放同样做 markdown 渲染（与实时消息一致）
      const at=el&&el.querySelector('.at');
      if(at)renderMarkdown(at);
    }
  });
  // 运行过程回放（落盘的 tool 调用序列，可折叠）
  // 结构化工具卡片（role==='tool'）已经把「调了什么/参数/输出」画全了，
  // runLogs 里的命令行回显是同一条数据的旧格式，再列一遍就是重复。
  // 这里只保留卡片装不下的东西：告警、沙箱降级提示、真实错误。
  if(c.runLogs&&c.runLogs.length){
    const ECHO=/^["']?[\w./:\\-]*(powershell|pwsh|cmd|bash|sh|python[\d.]*)(\.exe)?["']?\s/i;
    const NOISE=/Skill descriptions were shortened|Model metadata|Reading additional input|OutputTextDelta without active item|ReasoningSummary/i;
    const logs=c.runLogs.filter(l=>{
      const t=String((l&&l.text)||'').trim();
      if(!t)return false;
      if(NOISE.test(t))return false;
      if(ECHO.test(t))return false;
      return true;
    });
    // 噪音全滤掉时不画空面板；但只要还剩一条，就把事件流入口带上——
    // 摘要被滤掉不等于原始账本没价值（rc / 模型 / 成败只在事件流里）。
    if(logs.length){
      const rblock=document.createElement('div');rblock.className='runlog';
      rblock.innerHTML='<div class="runlog-t">'+icon('tool')+' 运行提示（'+logs.length+' 条）<button class="rl-ev" type="button" title="按事件流时间线查看（含 rc / 模型 / 成败）">'+icon('clock')+'</button><span class="rl-toggle">▸</span></div><div class="runlog-b" style="display:none"></div>';
      const body=rblock.querySelector('.runlog-b');
      const renderLogs=()=>{
        body.innerHTML=logs.map(l=>{
          let t='--:--:--';try{t=new Date(l.at).toTimeString().slice(0,8);}catch{}
          return '<div class="rl-item"><span class="rl-time">'+t+'</span><span class="rl-text">'+esc(l.text)+'</span></div>';
        }).join('');
      };
      renderLogs();
      rblock.querySelector('.runlog-t').onclick=()=>{const b=rblock.querySelector('.runlog-b');const show=b.style.display==='none';b.style.display=show?'':'none';rblock.querySelector('.rl-toggle').textContent=show?'▾':'▸';};
      // 事件流：runLog 是"给人看的摘要"，事件流是带 type / rc / 模型 / 成败的原始账本。
      // 两者共用这一块折叠面板，不再为它单开一个页面。
      rblock.querySelector('.rl-ev').onclick=async e=>{
        e.stopPropagation();
        const b=rblock.querySelector('.runlog-b');
        b.style.display='';rblock.querySelector('.rl-toggle').textContent='▾';
        body.innerHTML='<div class="rl-item"><span class="rl-text">读取事件流…</span></div>';
        try{
          const r=await api.events(c.id,{limit:300});
          const evs=(r&&(r.events||r.timeline))||[];
          if(!evs.length){ body.innerHTML='<div class="rl-item"><span class="rl-text">这个会话还没有事件记录。</span></div>'; return; }
          body.innerHTML=evs.slice().reverse().map(ev=>{
            const at=ev.at||ev.ts||ev.time||0;
            let t='--:--:--';try{t=new Date(at).toTimeString().slice(0,8);}catch{}
            const extra=[ev.model,ev.rc!=null?'rc='+ev.rc:'',ev.ok===false?'失败':''].filter(Boolean).join(' ');
            return '<div class="rl-item"><span class="rl-time">'+t+'</span><span class="rl-text"><b>'+esc(String(ev.type||'?'))+'</b> '+esc(extra)+'</span></div>';
          }).join('');
        }catch(err){
          body.innerHTML='<div class="rl-item"><span class="rl-text">事件流读取失败：'+esc(String((err&&err.message)||err))+'</span></div>';
        }
      };
      els.msgs.appendChild(rblock);
    }
  }
  // 空会话：铺起点卡，而不是留一整屏白
  if(!els.msgs.children.length)showEmptyState();
  switchView('Chat');
  loadConvs();
  updateImgBtnState();
}

/* ===== 聊天头模型快速切换 ===== */
let _chModelWired=false;
export function syncChModel(){
  const sel=document.getElementById('chModel');
  if(!sel)return;
  if(state.groupMode){sel.style.display='none';return}
  sel.style.display='';
  // 默认是 Nova 内核；远程节点作为唯一例外也出现在列表里（服务端已放行 type=node）。
  // 其它本地执行器仍被服务端标成不可派单，不会列在这里。
  const execs=state.models.filter(m=>m.canAgent);
  const html=execs.map(m=>m.available===false
    ? '<option value="'+esc(m.id)+'" disabled title="'+esc(m.availWhy||'本机未安装')+'">'+esc(m.name||m.id)+'（未安装）</option>'
    : '<option value="'+esc(m.id)+'">'+esc(m.name||m.id)+'</option>').join('');
  if(sel.innerHTML!==html)sel.innerHTML=html;
  const first=(execs[0]&&execs[0].id)||'nova-kernel';
  const cur=state.currentModel&&execs.some(m=>m.id===state.currentModel)?state.currentModel:first;
  state.currentModel=cur;
  sel.value=cur;
  if(!_chModelWired){
    _chModelWired=true;
    sel.onchange=async()=>{
      const v=sel.value||cur;
      state.currentModel=v;
      renderModelSel();
      updateImgBtnState();
      if(state.currentConv){try{await api.setConvModel(state.currentConv,v)}catch{}}
    };
  }
}

/* ===== 模型选择器 ===== */
export function renderModelSel(){
  if(state.groupMode){
    els.selName.textContent='💬 群聊';
    els.selSec.textContent='多人';
    els.selGrp.textContent=state.curGroupAgents?state.curGroupAgents.length+'人':'';
    syncChModel();
    return;
  }
  const m=state.models.find(mm=>mm.id===state.currentModel)||{};
  els.selName.textContent=m.name||'Nova 内核';
  els.selSec.textContent='Agent';
  // 分组名与类型名相同时不要重复显示（原来会渲染成 "Agent | Codex Agent | Agent"）
  const grp=m.group||'';
  els.selGrp.textContent=(grp&&grp!==els.selSec.textContent)?grp:'';
  syncChModel();
}

function groupModels(list){
  const groups={};
  list.forEach(m=>{const g=m.group||'其他';(groups[g]=groups[g]||[]).push(m)});
  return Object.keys(groups).map(g=>
    '<div class="sheetgrp">'+esc(g)+'</div>'+groups[g].map(m=>
      `<div class="sheetopt ${m.id===state.currentModel?'sel':''}${m.available===false?' unavail':''}" data-id="${m.id}"${m.available===false&&m.availWhy?' title="'+esc(m.availWhy)+'"':''}>
        <span class="nm">${esc(m.name)}${m.canAgent?'<span class="tag">干</span>':''}${m.available===false?'<span class="tag warn">未安装</span>':''}</span>
        <span class="ck">✓</span></div>`
    ).join('')
  ).join('');
}

export function buildSheet(){
  const agents=state.models.filter(m=>m.canAgent);
  // 单执行器阶段：不提供「自动挑选」，也不开放群聊入口（服务端也只会有内核一个成员）
  const solo=agents.length
    ? '<div class="sheetsec">执行器<span class="en">能读文件 / 跑命令 / 改代码</span></div>'+groupModels(agents)
    : '<div class="empty">暂无可用执行器</div>';
  const agentOpts=agents.map(a=>`<div class="relayopt" data-id="${a.id}"><span class="rnum"></span><span class="nm">${esc(a.name)}<span class="tag">干</span></span></div>`).join('');
  els.sheetBody.innerHTML=`
    <div class="modetabs"><span class="mtab on" data-mode="solo">单人</span></div>
    <div class="msolo">${solo}<p class="relayhint" style="margin:10px 4px 2px">任务默认由 Nova 内核执行；选中远程节点可派给另一台机器上的 agent 处理。</p></div>
    <div class="mgroup" style="display:none">
      <p class="relayhint">选要拉进群的 agent（至少2个）。新建后你发的每条消息群里全员可见，各自判断谁来接；「讨论：」开头则多轮深入（会弹出轮数选择）。</p>
      <div class="relaybody">${agentOpts}</div>
      <button class="modbtn primary" id="groupStart">开始群聊</button>
    </div>`;
  els.sheetBody.querySelectorAll('.sheetopt').forEach(o=>o.onclick=()=>selectModel(o.dataset.id));
  els.sheetBody.querySelectorAll('.mtab').forEach(t=>t.onclick=()=>{
    els.sheetBody.querySelectorAll('.mtab').forEach(x=>x.classList.remove('on'));
    t.classList.add('on');
    const grp=t.dataset.mode==='group';
    els.sheetBody.querySelector('.msolo').style.display=grp?'none':'';
    els.sheetBody.querySelector('.mgroup').style.display=grp?'':'none';
  });
  const picked=[];
  els.sheetBody.querySelectorAll('.relayopt').forEach(o=>o.onclick=()=>{
    const id=o.dataset.id;const i=picked.indexOf(id);
    if(i>=0){picked.splice(i,1);o.classList.remove('on');o.querySelector('.rnum').textContent='';}
    else{picked.push(id);o.classList.add('on');o.querySelector('.rnum').textContent=picked.length;}
  });
  let groupRounds=2;
  els.sheetBody.querySelector('#groupStart').onclick=async()=>{
    if(picked.length<2){setStat('请至少选2个参与讨论的 agent','err');return}
    try{
      const c=await api.newConversation({groupAgents:picked});
      els.sheet.classList.remove('show');
      openConv(c.id);
    }catch(e){addErr('创建群聊失败')}
  };
}

/* ===== 微信群化：群顶栏成员头像行 + 成员管理 ===== */
export function renderGroupAvatars(){
  const box=els.groupAvatars;
  if(!box)return;
  const ids=state.curGroupAgents||[];
  const hasIds=ids.some(id=>id!==''); // 排除空串(单模型群聊)避免误显示空头像
  box.innerHTML='';
  ids.filter(id=>id&&id!=='llm').forEach(id=>{
    const m=state.models.find(mm=>mm.id===id);
    const nm=(m&&m.name)||id;
    const av=agentAvatar(id), ac=agentAvatarClass(id);
    const el=document.createElement('div');
    el.className='qb-av';
    el.title=nm;
    el.innerHTML=`<span class="qb-avc ${ac}">${esc(av)}</span><span class="qb-avn">${esc(nm.replace(/^(Codex Agent|Hermes|DeepSeek Harness|OpenClaw 节点|火山).*$/,'$1'))}</span>`;
    el.onclick=()=>openGroupManager();
    box.appendChild(el);
  });
  // 末尾 "+" 加人
  const plus=document.createElement('div');
  plus.className='qb-av qb-add';plus.title='管理群成员';
  plus.innerHTML='<span class="qb-avc av-add">+</span><span class="qb-avn">管理</span>';
  plus.onclick=()=>openGroupManager();
  box.appendChild(plus);
}

// 群成员管理面板(微信群化)：列所有可选 agent，勾选增减
export function openGroupManager(){
  const agents=state.models.filter(mm=>mm.canAgent&&mm.id!=='llm');
  const cur=(state.curGroupAgents||[]).filter(id=>id&&id!=='llm');
  const body=agents.map(m=>{
    const on=cur.includes(m.id)?' on':'';
    const sel=cur.includes(m.id)?'✓':'';
    return `<div class="gm-row${on}" data-id="${m.id}">
      <span class="qb-avc gm-av ${agentAvatarClass(m.id)}">${esc(agentAvatar(m.id))}</span>
      <span class="gm-nm">${esc(m.name)}</span>
      <span class="gm-ck">${on?sel:''}</span>
    </div>`;
  }).join('')||'<div class="empty">暂无可加入的 agent</div>';
  const curIds=[...cur];
  const wrap=document.createElement('div');
  wrap.className='gm-box';
  wrap.innerHTML=`
    <div class="gm-panel">
      <div class="gm-hd">群成员 <span class="gm-hint">点选增减，随时生效</span></div>
      <div class="gm-list">${body}</div>
      <div class="gm-foot">
        <button class="gm-btn gm-cancel" id="gmCancel">取消</button>
        <button class="gm-btn gm-save" id="gmSave">确定</button>
      </div>
    </div>`;
  wrap.onclick=e=>{if(e.target===wrap)wrap.remove()};
  document.body.appendChild(wrap);
  wrap.querySelectorAll('.gm-row').forEach(row=>{
    row.onclick=()=>{
      const id=row.dataset.id;const i=curIds.indexOf(id);
      if(i>=0){curIds.splice(i,1);row.classList.remove('on');row.querySelector('.gm-ck').textContent='';}
      else{curIds.push(id);row.classList.add('on');row.querySelector('.gm-ck').textContent='✓';}
    };
  });
  wrap.querySelector('#gmCancel').onclick=()=>wrap.remove();
  wrap.querySelector('#gmSave').onclick=()=>{
    if(curIds.length<2){setStat('群聊至少保留2个成员','err');return;}
    state.curGroupAgents=curIds;
    renderGroupAvatars();
    setStat('群聊：'+curIds.map(id=>modelName(state.models,id)).join(' + ')+'（消息全员可见）','live');
    sendGroupMembers(curIds);
    wrap.remove();
  };
}

export async function selectModel(id){
  state.currentModel=id;
  renderModelSel();buildSheet();
  els.sheet.classList.remove('show');
  updateImgBtnState();
  // 选了本机没有的执行器：不拦（也许用户刚装好、探测缓存旧了），但把话说在前面
  const mm=state.models.find(x=>x.id===id);
  if(mm&&mm.available===false)setStat((mm.name||id)+' 本机未检测到：'+(mm.availWhy||'需先安装')+'。直接发送会失败','err');
  // 只切换模型，不再强制新建会话（对齐主流产品：新建零选择，模型随时切）
  if(state.currentConv)return;
  // 没有任何会话时才顺手建一个
  try{
    const c=await api.newConversation({model:id});
    await openConv(c.id);
    loadConvs();
  }catch(e){ addErr('新建会话失败'); }
}

// 新建会话直通：零选择，固定由 Nova 内核执行
export async function newConvDirect(){
  try{
    const c=await api.newConversation({model:'nova-kernel'});
    els.sheet.classList.remove('show');
    await openConv(c.id);
    loadConvs();
  }catch(e){ addErr('新建会话失败'); }
}

export async function loadLastConv(){
  try{
    const list=await api.conversations();
    // 首屏不能直接取 list[0]：微信会话一有来消息就排到第一，刷新页面就被扔进「微信 · xxx」。
    // 优先续上次打开的，其次最近一个网页会话。
    const saved=(()=>{try{return localStorage.getItem('nova_last_conv')||''}catch{return ''}})();
    const id=pickInitialConv(list,saved);
    if(id)openConv(id);
  }catch(e){}
}

export function initModels(){
  api.models().then(r=>{
    state.models=r;
    // 单执行器阶段：默认固定 Nova 内核，打开就是它
    state.currentModel='nova-kernel';
    renderModelSel();buildSheet();
    loadLastConv();
  }).catch(e=>{
    // 模型表拉不到不该在输入框上方挂一个红叉：用户看到的是「页面坏了」，
    // 其实只是执行器列表没取到。降级成选择器描个橙边 + 控制台可查；
    // 会话列表照常加载（以前这条 catch 把首屏续会话也一起带没了）。
    console.warn('[models] 列表加载失败', (e && e.message) || e);
    if(els.modelSel){ els.modelSel.classList.add('sel-err'); els.modelSel.title='模型列表加载失败，点开可重试'; }
    loadLastConv();
  });
  els.modelSel.onclick=()=>{els.sheet.classList.add('show');buildSheet();};
  els.sheet.onclick=e=>{if(e.target.id==='sheet'||e.target.id==='sheetClose')els.sheet.classList.remove('show')};
  if(els.newConv)els.newConv.onclick=newConvDirect;
  document.getElementById('btnNew').onclick=newConvDirect;
}
