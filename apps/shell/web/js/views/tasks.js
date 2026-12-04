/* ===== 任务中心：后台任务列表 + 新建/重跑/取消/删除 ===== */
import { state, els } from '../state.js';
import { esc, fmtTime, agentColor } from '../utils.js';
import { api } from '../api.js';
import { openModal, closeModal } from '../modal.js';
import { openConv } from './conv.js';
import { addPlan, addErr } from './chat.js';

const ST = {
  queued: { t: '排队中', c: 'st-q' },
  running: { t: '运行中', c: 'st-r' },
  done: { t: '完成', c: 'st-d' },
  failed: { t: '失败', c: 'st-f' },
  cancelled: { t: '已取消', c: 'st-c' },
};

export async function loadTasks(){
  try{
    const [r, runs]=await Promise.all([api.tasks(), api.longruns().catch(()=>[])]);
    state.tasks=await r;
    state.longruns=await runs||[];
    renderTasks();
  }catch{ addErr('任务列表加载失败'); }
}

// 任务中心打开时每 5 秒刷新长跑进度；不打开就不轮询，省事
setInterval(() => {
  const v = document.getElementById('viewTasks');
  if (v && v.classList.contains('active')) loadTasks();
}, 5000);

/* ===== 长跑卡片：进度实时可见，不用去翻会话 ===== */
function longrunCard(x){
  const statusMap={running:'进行中',starting:'启动中',waiting:'待人拍板',finished:'已结束'};
  const st=statusMap[x.state]||x.state||'进行中';
  const mins=Math.floor((x.elapsedSec||0)/60), secs=(x.elapsedSec||0)%60;
  const summary=(x.summary||'（本轮还没上报）').slice(0,220);
  const goal=(x.goal||'').replace(/\s+/g,' ').slice(0,100);
  return `<div class="taskcard lrcard" data-conv="${esc(x.convId||'')}">
    <div class="tc-top">
      <span class="tk-badge st-r">▶ 长跑</span>
      <span class="tk-model">${esc(x.stage||'')} 第 ${x.round||0}/${x.maxRounds||20} 轮</span>
      <span class="tk-el">已跑 ${mins}分${secs}秒</span>
      <span class="tk-time">${esc(st)}</span>
    </div>
    <div class="tk-prompt" title="${esc(goal)}">${esc(goal)}</div>
    ${x.pendingQuestions?`<div class="tk-res" style="color:var(--warn)">❓ ${x.pendingQuestions} 个问题待人拍板——打开会话回答</div>`:''}
    <div class="tk-res"><b>本轮：</b>${esc(summary)}</div>
    ${x.next?`<div class="tk-res" style="color:var(--muted)"><b>下一步：</b>${esc(x.next.slice(0,160))}</div>`:''}
    <div class="tk-actions">
      <button class="tk-btn" data-act="open">打开会话看详情</button>
      <button class="tk-btn danger" data-act="stop">⏹ 停止</button>
    </div>
  </div>`;
}

function bindLongruns(){
  const box=document.getElementById('longrunList');
  if(!box)return;
  box.innerHTML=(state.longruns||[]).map(longrunCard).join('');
  box.querySelectorAll('.lrcard').forEach(card=>{
    const conv=card.dataset.conv;
    card.querySelectorAll('[data-act]').forEach(btn=>{
      btn.onclick=async e=>{
        e.stopPropagation();
        if(btn.dataset.act==='open'){ openConv(conv); return; }
        if(btn.dataset.act==='stop'){
          if(!confirm('停止这条长跑？当前跑到一半的轮次会被取消。'))return;
          try{ await api.stopLongrun(conv,'用户在任务中心手动停止'); addPlan('⏹ 长跑已停止'); loadTasks(); }
          catch(err){ addErr('停止失败：'+err.message); }
        }
      };
    });
    card.onclick=()=>{ if(conv)openConv(conv); };
  });
}

export function renderTasks(){
  bindLongruns();
  if(!state.tasks||!state.tasks.length){els.taskList.innerHTML='<div class="empty"><span class="eico">📋</span>暂无后台任务，点「新建」提交一个长任务</div>';return}
  els.taskList.innerHTML=state.tasks.map(t=>{
    const st=ST[t.status]||{t:t.status,c:'st-c'};
    const m=(state.models.find(mm=>mm.id===t.model)||{name:t.model}).name;
    const prompt=esc(t.prompt||'').length>60?esc(t.prompt).slice(0,60)+'…':esc(t.prompt||'');
    const time=t.finishedAt?fmtTime(t.finishedAt):fmtTime(t.createdAt);
    const res=t.resultPreview?`<div class="tk-res">${esc(t.resultPreview)}</div>`:'';
    const canCancel=(t.status==='queued'||t.status==='running');
    const canRetry=(t.status==='done'||t.status==='failed'||t.status==='cancelled');
    return `<div class="taskcard" data-id="${t.id}" data-conv="${esc(t.convId||'')}">
      <div class="tc-top">
        <span class="tk-badge ${st.c}">${st.t}</span>
        <span class="tk-model">${esc(m)}</span>
        <span class="tk-el">${t.elapsed?('耗时 '+t.elapsed+'s'):''}</span>
        <span class="tk-time">${time}</span>
      </div>
      <div class="tk-prompt">${prompt}</div>
      ${res}
      <div class="tk-actions">
        ${canRetry?'<button class="tk-btn" data-act="retry">↻ 重跑</button>':''}
        ${canCancel?'<button class="tk-btn" data-act="cancel">⏹ 取消</button>':''}
        <button class="tk-btn danger" data-act="del">✕ 删除</button>
      </div>
    </div>`;
  }).join('');
  els.taskList.querySelectorAll('.taskcard').forEach(card=>{
    card.querySelectorAll('[data-act]').forEach(btn=>{
      btn.onclick=async e=>{
        e.stopPropagation();
        const id=card.dataset.id;const act=btn.dataset.act;
        if(act==='del'){await api.delTask(id);loadTasks();}
        else if(act==='cancel'){await api.cancelTask(id);loadTasks();}
        else if(act==='retry'){await api.retryTask(id);addPlan('↻ 已重新提交任务');loadTasks();}
      };
    });
    card.onclick=()=>{ if(card.dataset.conv)openConv(card.dataset.conv); };
  });
}

/* ===== 新建后台任务 ===== */
function openNewTask(){
  const models=state.models.filter(m=>m.canAgent);
  if(!models.length){addErr('Nova 内核未就绪');return;}
  const opts=models.map(m=>`<option value="${m.id}">${esc(m.name)}${m.canAgent?'（可执行）':''}</option>`).join('');
  openModal('📋 新建后台任务',
    '<div class="mfield"><label>模型</label><select id="ntModel">'+opts+'</select></div>'+
    '<div class="mfield"><label>任务内容</label><textarea id="ntPrompt" rows="4" placeholder="交给 agent 在后台执行，切后台/断网也不丢…"></textarea></div>'+
    '<div class="mfield" style="font-size:12px;color:var(--muted)">提交后由后台执行器排队执行，结果自动落盘并通知。</div>',
    '<button class="btn-primary" id="ntSubmit">提交任务</button>');
  document.getElementById('ntSubmit').onclick=async()=>{
    const model=document.getElementById('ntModel').value;
    const prompt=document.getElementById('ntPrompt').value.trim();
    if(!prompt)return;
    closeModal();
    try{
      await api.newTask({model,prompt,convId:state.currentConv||null});
      addPlan('📋 后台任务已提交 → '+esc(model));
      loadTasks();
    }catch{addErr('提交失败');}
  };
}

export function initTasks(){
  els.taskList=document.getElementById('taskList');
  els.btnTemplates=document.getElementById('btnTemplates');
  state.tasks=[];
  document.getElementById('newTask').onclick=openNewTask;
  if(els.btnTemplates)els.btnTemplates.onclick=openTemplates;
}
/* ===== 任务模板 / 配方库 ===== */
async function openTemplates(){
  let list=[];
  try{ list=await api.templates(); }catch{ addErr('模板加载失败'); return; }
  renderTemplates(list);
}

function renderTemplates(list){
  const head='<div style="display:flex;justify-content:flex-end;margin-bottom:10px"><button class="btn-primary" id="tplNew">＋ 新建模板</button></div>';
  const body=list&&list.length
    ? list.map(t=>`
        <div class="tpl-item" data-id="${esc(t.id)}">
          <div class="tpl-head">
            <span class="tpl-name">${esc(t.name)}</span>
            <span class="tpl-model">${esc((state.models.find(mm=>mm.id===t.model)||{name:t.model}).name)}</span>
          </div>
          ${t.desc?`<div class="tpl-desc">${esc(t.desc)}</div>`:''}
          <div class="tpl-meta">
            <span class="tpl-param">${(t.params&&t.params.length)?t.params.length+' 个参数':'无参数'}</span>
            <span class="tpl-time">${esc(fmtTime(t.at))}</span>
          </div>
          <div class="tpl-actions">
            <button class="tpl-btn primary" data-run="${esc(t.id)}">▶ 执行</button>
            <button class="tpl-btn" data-edit="${esc(t.id)}">✎ 编辑</button>
            <button class="tpl-btn danger" data-del="${esc(t.id)}">✕ 删除</button>
          </div>
        </div>
      `).join('')
    : '<div class="empty"><span class="eico">📑</span>暂无模板，点上方「＋ 新建模板」创建第一个</div>';
  openModal('📑 任务模板 / 配方库', head+'<div class="tpl-list" id="tplList">'+body+'</div>','<button class="btn-primary" id="tplClose">关闭</button>');
  document.getElementById('tplClose').onclick=closeModal;
  document.getElementById('tplNew').onclick=()=>{ openNewTemplate(); };
  const listEl=document.getElementById('tplList');
  listEl.querySelectorAll('[data-run]').forEach(b=>{
    b.onclick=()=>{ const t=list.find(x=>x.id===b.dataset.run); if(t)openRunTemplate(t); };
  });
  // 编辑：/api/templates/:id (PUT) 一直有、页面只能建和删——改一个标点都得删了重建。
  listEl.querySelectorAll('[data-edit]').forEach(b=>{
    b.onclick=()=>{ const t=list.find(x=>x.id===b.dataset.edit); if(t)openNewTemplate(t); };
  });
  listEl.querySelectorAll('[data-del]').forEach(b=>{
    b.onclick=async()=>{
      if(!confirm('删除这个模板？')) return;
      try{ await api.delTemplate(b.dataset.del); addPlan('📑 模板已删除'); openTemplates(); }catch{ addErr('删除失败'); }
    };
  });
}

function openNewTemplate(existing){
  const editing=!!(existing&&existing.id);
  const models=state.models.filter(m=>m.canAgent);
  if(!models.length){ addErr('Nova 内核未就绪'); return; }
  const prefer=(existing&&existing.model)||null;
  const defaultModel=(prefer&&models.some(m=>m.id===prefer))?prefer:models[0].id;
  const opts=models.map(m=>`<option value="${esc(m.id)}" ${m.id===defaultModel?'selected':''}>${esc(m.name)}${m.canAgent?'（可执行）':''}</option>`).join('');
  openModal(editing?'📑 编辑模板':'📑 新建模板',
    '<div class="mfield"><label>名称</label><input type="text" id="tplName" placeholder="给模板起个名字"></div>'+
    '<div class="mfield"><label>描述（可选）</label><input type="text" id="tplDesc" placeholder="模板用途说明"></div>'+
    '<div class="mfield"><label>模型</label><select id="tplModel">'+opts+'</select></div>'+
    '<div class="mfield"><label>模板内容</label><textarea id="tplPrompt" rows="5" placeholder="支持 {{变量名}} 占位符"></textarea></div>'+
    '<div class="mfield"><label>参数列表（可选，一行一个）</label><textarea id="tplParams" rows="3" placeholder="变量名:标签:默认值&#10;例如：&#10;topic:主题:人工智能&#10;count:数量:3"></textarea></div>',
    '<button id="tplCancel">取消</button><button class="btn-primary" id="tplSubmit">'+(editing?'保存':'创建')+'</button>');
  if(editing){
    document.getElementById('tplName').value=existing.name||'';
    document.getElementById('tplDesc').value=existing.desc||'';
    document.getElementById('tplPrompt').value=existing.prompt||'';
    document.getElementById('tplParams').value=(Array.isArray(existing.params)?existing.params:[])
      .map(p=>[p.name||'',p.label||p.name||'',p.default||''].join(':')).join('\n');
  }
  document.getElementById('tplCancel').onclick=closeModal;
  document.getElementById('tplSubmit').onclick=async()=>{
    const name=document.getElementById('tplName').value.trim();
    const desc=document.getElementById('tplDesc').value.trim();
    const model=document.getElementById('tplModel').value;
    const prompt=document.getElementById('tplPrompt').value.trim();
    const paramsRaw=document.getElementById('tplParams').value.trim();
    if(!name){ addErr('名称不能为空'); return; }
    if(!prompt){ addErr('模板内容不能为空'); return; }
    const params=parseTplParams(paramsRaw);
    const payload={name,desc,model,prompt,params};
    try{
      if(editing) await api.putTemplate(existing.id,payload);
      else await api.newTemplate(payload);
      closeModal();
      addPlan(editing?'📑 模板「'+name+'」已保存':'📑 模板「'+name+'」已创建');
      openTemplates();
    }catch{ addErr(editing?'保存失败':'创建失败'); }
  };
}

function parseTplParams(raw){
  if(!raw) return [];
  const out=[];
  raw.split('\n').forEach(line=>{
    line=line.trim();
    if(!line) return;
    const parts=line.split(':').map(s=>s.trim());
    const name=parts[0]||'';
    if(!name) return;
    out.push({
      name,
      label: parts[1] || name,
      placeholder: parts[1] || name,
      default: parts[2] || '',
    });
  });
  return out;
}

function openRunTemplate(t){
  const params=Array.isArray(t.params)?t.params:[];
  const preview='<div class="mfield"><label>模板预览</label><div class="tpl-preview">'+esc(t.prompt||'')+'</div></div>';
  const fields=params.length
    ? params.map(p=>
        '<div class="mfield"><label>'+esc(p.label||p.name)+'</label><input type="text" id="tplRun_'+esc(p.name)+'" placeholder="'+esc(p.placeholder||p.label||p.name)+'" value="'+esc(p.default||'')+'"></div>'
      ).join('')
    : '<div class="mfield" style="font-size:12px;color:var(--muted)">该模板无参数，直接提交即可。</div>';
  openModal('📑 执行模板：'+esc(t.name), preview+fields,
    '<button id="tplRunCancel">取消</button><button class="btn-primary" id="tplRunSubmit">提交后台任务</button>');
  document.getElementById('tplRunCancel').onclick=closeModal;
  document.getElementById('tplRunSubmit').onclick=async()=>{
    const values={};
    params.forEach(p=>{ values[p.name]=document.getElementById('tplRun_'+p.name).value; });
    closeModal();
    try{
      await api.runTemplate(t.id, values, state.currentConv||null);
      addPlan('📑 已用模板提交任务');
      loadTasks();
    }catch{ addErr('提交失败'); }
  };
}
