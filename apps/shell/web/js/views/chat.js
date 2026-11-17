/* ===== 聊天渲染 + 视图切换 + 发送 ===== */
import { state, els } from '../state.js';
import { api } from '../api.js';
import { esc, agentColor, agentAvatar, agentAvatarClass } from '../utils.js';
import { icon, toolIcon, toolKind } from '../icons.js';
import { openModal, closeModal } from '../modal.js';
import { loadConvs, openConv, renderModelSel, buildSheet } from './conv.js';
import { loadFiles } from './files.js';
import { showSettingsMenu } from './settings.js';
import { loadNotifs, renderNotifs } from './notif.js';
import { loadSkills, loadHermesSkills, openSkillPicker, syncSkillPicker, closeSkillPicker } from './skills.js';
import { loadTasks } from './tasks.js';
import { loadMemory } from './memory.js';
import { connect, enqueue, sendStop } from '../ws.js';

/* ===== 视图切换 ===== */
export function switchView(name){
  // 终端是聊天内的抽屉，不属于主视图切换；任何主视图切换都收起它
  const vt=document.getElementById('viewTerm');
  if(vt)vt.classList.remove('active');
  ['Chat','Settings','Files','Library','Apps','Tasks','Memory','Skills','Mcp'].forEach(v=>document.getElementById('view'+v).classList.toggle('active',v===name));
  const _tm={Chat:'Chat',Tasks:'Tasks',Files:'Files',Library:'Library',Apps:'Apps',Settings:'Settings',Memory:'Memory',Skills:'Skills',Mcp:'Mcp'};
  document.querySelectorAll('.tabitem').forEach(t=>t.classList.toggle('on', _tm[name]===t.dataset.v));
  if(name==='Files')loadFiles(els.fileHead.dataset.cwd||'');
  if(name==='Settings')showSettingsMenu();
  if(name==='Tasks')loadTasks();
  if(name==='Memory')loadMemory();
}

/* ===== 聊天渲染 ===== */
export function scroll(){els.msgs.scrollTop=els.msgs.scrollHeight}
/** 有真实消息进来时收掉首屏起点卡，否则它会挂在第一条消息上面 */
function clearEmptyState(){
  const e=els.msgs&&els.msgs.querySelector('.nx-empty');
  if(e)e.remove();
}
export function setStat(t,cls){els.stat.textContent=t;els.dot.className='dot '+(cls||'')}

export function showThinking(label){
  if(state.thinkingEl)return;
  clearEmptyState();
  const d=document.createElement('div');d.className='msg typing';
  let t=label||'正在思考…';
  if(t.length>16)t=t.slice(0,16)+'…';
  d.innerHTML='<span class="tb"></span><span class="tb"></span><span class="tb"></span><span class="tl"></span>';
  d.querySelector('.tl').textContent=t;
  els.msgs.appendChild(d);scroll();state.thinkingEl=d;
}

export function hideThinking(){if(state.thinkingEl){state.thinkingEl.remove();state.thinkingEl=null;}}

/* ===== 讨论轮数条：输入「讨论：」前缀时显示，否则隐藏 ===== */
function showDiscussBar(){const b=document.getElementById('discussBar');if(b)b.style.display='flex';}
function hideDiscussBar(){const b=document.getElementById('discussBar');if(b)b.style.display='none';}
function syncDiscussBar(val){
  const isGroup=state.curGroupAgents&&state.curGroupAgents.length;
  const dm=isGroup?String(val||'').match(/^(?:大家讨论|讨论|@所有人)[:：]\s*/):null;
  if(dm)showDiscussBar();else hideDiscussBar();
}

/* 把 content（字符串 / 多模态数组 / {text,hasImage} 简写）规范成展示用 {text, hasImage} */
export function contentToParts(c){
  if(c==null)return{text:'',hasImage:false,images:[],videos:[]};
  if(Array.isArray(c)){
    const parts=[];let hasImage=false;const images=[];const videos=[];
    c.forEach(p=>{ if(!p)return; if(p.type==='text'&&p.text)parts.push(p.text); else if(p.type==='image_url'){hasImage=true;const u=p.image_url&&(p.image_url.url||p.image_url);if(u)images.push(u);} else if(p.type==='video_url'){const u=p.video_url&&(p.video_url.url||p.video_url);if(u)videos.push(u);} });
    return{text:parts.join('\n'),hasImage,images,videos};
  }
  if(typeof c==='object'&&(c.text||c.hasImage||c.images||c.videos))return{text:c.text||'',hasImage:!!c.hasImage,images:c.images||[],videos:c.videos||[]};
  return{text:String(c),hasImage:false,images:[],videos:[]};
}

export function addUser(content){
  clearEmptyState();
  const d=document.createElement('div');d.className='msg user';
  const{text,hasImage,images,videos}=contentToParts(content);
  d.dataset.i = state.msgSeq++;
  // 头行：标签 + 删除
  const hd=document.createElement('div');hd.className='hd';
  const who=document.createElement('span');who.className='m u';who.textContent='我';
  const del=document.createElement('button');del.className='delbtn';del.type='button';del.title='删除消息';del.innerHTML=icon('close');
  hd.appendChild(who);hd.appendChild(del);
  d.appendChild(hd);
  // 正文
  const bd=document.createElement('div');bd.className='ub';
  if(text) bd.textContent=text;
  (images||[]).forEach(u=>{
    const im=document.createElement('img');im.className='uimg';im.src=u;im.loading='lazy';im.alt='';
    im.onclick=(ev)=>{ev.stopPropagation();zoomMedia(u);};
    bd.appendChild(im);
  });
  (videos||[]).forEach(u=>{
    const vd=document.createElement('video');vd.className='msgvideo';vd.src=u;vd.controls=true;vd.preload='metadata';vd.playsInline=true;
    bd.appendChild(vd);
  });
  d.appendChild(bd);
  del.onclick=(ev)=>{ev.stopPropagation();deleteMsg(d,del);};
  _toolGroup=null; // 用户发言打断工具分组
  els.msgs.appendChild(d);scroll();return d;
}

export function addAsst(t,meta){
  clearEmptyState();
  const d=document.createElement('div');d.className='msg asst'+(meta&&meta.mode==='diff'?' diffmsg':'');
  d.dataset.i = state.msgSeq++;
  const mid=meta&&meta.model?meta.model:(state.currentModel||'');
  const mname=meta&&meta.model?((state.models.find(mm=>mm.id===meta.model)||{}).name||''):((state.models.find(mm=>mm.id===state.currentModel)||{}).name||'');
  // 模式徽章：原来是一个裸 emoji（🔗/💬/干/📝/📋）跟在模型名后面，
  // emoji 在不同字体里基线乱飘，深色下还发白。改成「线性图标 + 小字」的实体徽章。
  const MODE_TAG={relay:['network','接力'],discuss:['chat','讨论'],agent:['zap','执行'],diff:['edit','改动'],task:['report','任务']};
  const mt=MODE_TAG[meta&&meta.mode]||null;
  const tag=mt?' <span class="mtag mt-'+(meta&&meta.mode)+'">'+icon(mt[0])+mt[1]+'</span>':'';
  const ttsBtnHTML = '<button class="ttsbtn" type="button" title="朗读/停止" aria-label="朗读">'+icon('volume')+'</button>';
  const delBtnHTML = '<button class="delbtn" type="button" title="删除消息" aria-label="删除消息">'+icon('close')+'</button>';
  d.innerHTML=`<div class="hd"><span class="av ${agentAvatarClass(mid)}">${esc(agentAvatar(mid))}</span><span class="m ${agentColor(mid)}">${esc(mname)}${tag}</span>${delBtnHTML}<button class="cpbtn" type="button" title="复制消息" aria-label="复制消息">${icon('copy')}</button>${ttsBtnHTML}</div><div class="at"></div>`;
  const atEl0=d.querySelector('.at');atEl0.textContent=t||'';atEl0.style.whiteSpace='pre-wrap';
  if(meta&&meta.elapsed){const mm=d.querySelector('.at');mm.textContent+=(mm.textContent?'\n':'')+'─ 完成 ('+meta.elapsed+'s,'+(meta.rc===0?'成功':'失败')+') ─'}
  const at=d.querySelector('.at');
  const btn=d.querySelector('.cpbtn');
  btn.onclick=(ev)=>{ev.stopPropagation();copyText(at.textContent||'');flashCopied(btn);};
  const ttsBtn=d.querySelector('.ttsbtn');
  if(ttsBtn){ ttsBtn._at=at; ttsBtn.onclick=(ev)=>{ev.stopPropagation();toggleTts(ttsBtn);}; }
  const delBtn=d.querySelector('.delbtn');
  if(delBtn){ delBtn.onclick=(ev)=>{ev.stopPropagation();deleteMsg(d,delBtn);}; }
  if(at&&meta&&meta.mode){embedAgentMedia(at,t,meta);}
  if(meta&&meta.mode==='diff'){renderChangesCard(d.querySelector('.at'));}
  _toolGroup=null; // 新的助手发言打断工具分组，之后的调用另起一组
  els.msgs.appendChild(d);scroll();return d;
}

/* ===== 改动可信呈现卡片：逐文件 review、单文件 diff、采纳/回滚 =====
   挂在 diff 消息尾部；数据来自 /api/changes（当前项目未提交改动）。
   点 diff 看单文件改动，回滚还原单文件（未跟踪文件移入 .nova/discard 留底），
   全部采纳 = git 提交。 */
async function renderChangesCard(at){
  if(!at)return;
  let r;
  try{ r=await api.changes(); }catch{ return; }
  if(!r||!r.files||!r.files.length)return;
  const card=document.createElement('div');card.className='chgcard';
  card.innerHTML='<div class="chg-h">📝 本次改动 · '+r.files.length+' 个文件（未提交）</div>'
    + r.files.map(f=>'<div class="chg-row" data-p="'+esc(f.path)+'">'
      +'<span class="chg-st">'+esc(f.status||'M')+'</span>'
      +'<span class="chg-p" title="'+esc(f.path)+'">'+esc(f.path)+'</span>'
      +'<button type="button" class="chg-act chg-diff">diff</button>'
      +'<button type="button" class="chg-act chg-rb">回滚</button></div>').join('')
    +'<div class="chg-foot"><button type="button" class="chg-accept">✓ 全部采纳（提交）</button>'
    +'<span class="chg-note" style="display:none"></span></div>';
  at.appendChild(card);
  const note=card.querySelector('.chg-note');
  const say=s=>{note.textContent=s;note.style.display='';};
  card.querySelectorAll('.chg-row').forEach(row=>{
    const p=row.getAttribute('data-p');
    row.querySelector('.chg-diff').onclick=async()=>{
      try{
        const d=await api.changeDiff(p);
        openModal('📄 '+p,'<pre class="chgdiff">'+esc(d.diff||'（无差异）')+'</pre>','<button class="btn" onclick="document.querySelector(\'#modalClose\').click()">关闭</button>');
      }catch(e){addErr('读取 diff 失败：'+(e&&e.message||e));}
    };
    row.querySelector('.chg-rb').onclick=async()=>{
      if(!confirm('回滚 '+p+' 到上次提交状态？'))return;
      try{
        await api.discardChange(p);
        row.remove();
        if(!card.querySelector('.chg-row'))card.querySelector('.chg-h').textContent='📝 改动已全部回滚';
        say('已回滚 '+p);
      }catch(e){addErr('回滚失败：'+(e&&e.message||e));}
    };
  });
  card.querySelector('.chg-accept').onclick=async()=>{
    const paths=[...card.querySelectorAll('.chg-row')].map(x=>x.getAttribute('data-p'));
    if(!paths.length)return;
    try{
      const rr=await api.acceptChanges(paths,'Nova: 采纳 agent 改动');
      card.querySelectorAll('.chg-row,.chg-accept').forEach(x=>x.remove());
      card.querySelector('.chg-h').textContent='✓ 已提交 '+((rr&&rr.rev)||'');
      say('改动已提交（'+paths.length+' 个文件，rev '+(rr&&rr.rev||'')+'）');
    }catch(e){addErr('提交失败：'+(e&&e.message||e));}
  };
}

/* agent 回复里提到本地视频/图片文件名时，自动在对话里附加可看/可播放的媒体 */
async function embedAgentMedia(at, text, meta){
  if(!at||!text)return;
  const re=/(?:[^\s'\"`：:，。！？、；（）【】\/\\]+[\/\\])?([^\s'\"`：:，。！？、；（）【】\/\\]{1,120})\.(mp4|webm|mov|ogg|ogv|m4v|png|jpe?g|gif|webp)/gi;
  const cands=[];let m;
  while((m=re.exec(text))){ const full=(m[0]||'').trim(); if(full) cands.push(full); if(m[1]){ const baseOnly=m[1]+'.'+m[2]; if(baseOnly!==full) cands.push(baseOnly); } }
  if(!cands.length)return;
  for(const base of cands){
    try{
      const tok=(window.NOVA_TOKEN?'&token='+encodeURIComponent(window.NOVA_TOKEN):'');
      const src='/api/raw?path='+encodeURIComponent(base)+tok;
      const r=await fetch(src);
      if(!r.ok)continue;
      const ct=(r.headers.get('Content-Type')||'').toLowerCase();
      if(ct.startsWith('video/')){
        const v=document.createElement('video');
        v.className='msgvideo';v.controls=true;v.preload='metadata';v.playsInline=true;
        v.src=src;at.appendChild(v);scroll();return;
      } else if(ct.startsWith('image/')){
        const im=document.createElement('img');
        im.className='uimg';im.src=src;im.loading='lazy';im.alt='';im.style.cursor='zoom-in';
        im.onclick=(ev)=>{ev.stopPropagation();zoomMedia(src);};
        at.appendChild(im);scroll();return;
      }
    }catch(e){}
  }
}

/* 消息删除：按渲染序号（=后端存储 index）删除，成功后重载会话以重置序号 */
async function deleteMsg(d,btn){
  const i=Number(d.dataset.i);
  const cid=state.currentConv;
  if(!cid||Number.isNaN(i))return;
  btn.disabled=true;d.classList.add('deleting');
  try{
    const r=await api.delMessage(cid,i);
    if(!r.ok){addErr('删除失败');btn.disabled=false;d.classList.remove('deleting');return;}
    openConv(cid);
  }catch(e){btn.disabled=false;d.classList.remove('deleting');addErr('删除失败');}
}

/* 点击图片/视频放大查看 */
function zoomMedia(src){
  const safe=esc(src||'');
  if(/\.(mp4|webm|ogg|mov)([?#].*)?$/i.test(safe)){
    openModal('视频', `<video src="${safe}" controls autoplay style="max-width:100%;max-height:70vh;border-radius:10px"></video>`);
  }else{
    openModal('图片', `<img src="${safe}" style="max-width:100%;max-height:70vh;border-radius:8px;object-fit:contain">`);
  }
}

export function addTool(t){
  const d=document.createElement('div');d.className='msg tool';
  // 错误/警告行不再套「⚙ 」工具前缀，单独标红——之前 ✗ 报错也顶着齿轮混在工具流里，
  // 失败时一屏分不清哪条是进度哪条是事故
  const bad=/^[✗⚠]/.test(t);
  if(bad)d.classList.add('bad');
  const clean=(t.startsWith('⚙ ')||bad)?t:'⚙ '+t;
  d.innerHTML=`<span class="tick">›</span><span></span>`;d.querySelector('span:last-child').textContent=clean;
  els.msgs.appendChild(d);scroll();
}

/* ===== 工具调用卡片（结构化）：展示 agent 正在调用的工具 + 参数 + 输出 ===== */
function tcIcon(status){
  if(status==='running')return '<span class="tc-spin">'+icon('loader')+'</span>';
  if(status==='error')return '<span class="tc-ok tc-bad">'+icon('close')+'</span>';
  return '<span class="tc-ok">'+icon('check')+'</span>';
}

// 一行摘要：参数常常是一整条命令行（PowerShell 一长串，转义后满屏反斜杠），
// 直接把工具名当标题等于没信息。这里剥掉解释器前缀，露出真正的动作。
function toolSummary(tc){
  let a=String((tc&&tc.args)||'').replace(/\s+/g,' ').trim();
  if(!a)return '';
  a=a
    .replace(/^["']?[A-Za-z]:[\\/][^"']*?(?:powershell|pwsh|cmd|bash|sh|python[\d.]*)\.exe["']?\s*/i,'')
    .replace(/^["']?[^"'\s]*?\/(?:bash|sh|zsh|python[\d.]*)["']?\s*/,'')
    .replace(/^(?:-Command|-c|-lc|-e|-NoProfile)\b\s*/i,'')
    .replace(/^["']+|["']+$/g,'')
    .trim();
  return a.length>76?a.slice(0,76)+'…':a;
}

function buildToolCard(tc){
  const d=document.createElement('div');
  d.className='msg toolcard'+(tc.status==='running'?' running':' done');
  if(tc.id)d.dataset.toolId=tc.id;
  const summary=toolSummary(tc);
  d.innerHTML=`
    <button class="tc-head" type="button">
      <span class="tc-tool tc-kind-${toolKind(tc.tool)}">${toolIcon(tc.tool)}</span>
      <span class="tc-icon">${tcIcon(tc.status)}</span>
      <span class="tc-name"></span>
      ${summary?'<span class="tc-sum"></span>':''}
      <span class="tc-chev">▾</span>
    </button>
    <div class="tc-body">
      <div class="tc-sec">参数<pre class="tc-pre"></pre></div>
      <div class="tc-sec">输出<pre class="tc-pre"></pre></div>
    </div>`;
  // 命令行里含 < > & 很常见，统一走 textContent，不拼进 innerHTML
  d.querySelector('.tc-name').textContent=tc.tool||'tool';
  const sumEl=d.querySelector('.tc-sum');
  if(sumEl)sumEl.textContent=summary;
  const secs=d.querySelectorAll('.tc-pre');
  secs[0].textContent=tc.args||'(无参数)';
  secs[1].textContent=tc.output||(tc.status==='running'?'执行中…':'');
  d.querySelector('.tc-head').onclick=()=>{
    d.classList.toggle('open');
    scroll();
  };
  // 运行中默认展开，完成默认收起（除非用户已手动展开）
  if(tc.status==='running')d.classList.add('open');
  return d;
}

/* ===== 工具调用归组 =====
   一次任务常常连调 4-6 个工具，逐张卡片铺开会把正文挤成一条缝，
   而收起状态每张只有 "bash" 三个字母，信息量几乎为零。
   改成：连续的工具调用收进一个折叠组，组头写"执行了 N 步"，
   运行中展开、全部完成后自动收起。中间夹了助手发言就断开重开一组。 */
let _toolGroup = null;

function openToolGroup(){
  const g=document.createElement('div');
  g.className='msg toolgroup open';
  g.innerHTML='<button class="tg-head" type="button">'
    +'<span class="tg-icon">'+icon('tool')+'</span>'
    +'<span class="tg-count">执行中</span>'
    +'<span class="tg-kinds"></span>'
    +'<span class="tc-chev">▾</span></button>'
    +'<div class="tg-body"></div>';
  g.querySelector('.tg-head').onclick=()=>{g.classList.toggle('open');scroll();};
  els.msgs.appendChild(g);
  return g;
}

function refreshToolGroup(g){
  if(!g||!g.isConnected)return;
  const cards=g.querySelectorAll('.toolcard');
  const running=g.querySelectorAll('.toolcard.running').length;
  const bad=g.querySelectorAll('.toolcard.done .tc-bad').length;
  const cnt=g.querySelector('.tg-count');
  if(cnt){
    if(running)cnt.textContent='执行中 · 已跑 '+cards.length+' 步';
    else cnt.textContent='执行了 '+cards.length+' 步'+(bad?'（'+bad+' 步失败）':'');
  }
  // 收起状态下组头要能看出用了什么工具，否则只剩一个步数，等于没说
  const kinds=g.querySelector('.tg-kinds');
  if(kinds){
    const tally={};
    cards.forEach(c=>{const n=(c.querySelector('.tc-name')||{}).textContent||'';if(n)tally[n]=(tally[n]||0)+1;});
    kinds.textContent=Object.entries(tally).slice(0,3).map(([n,c])=>n+'×'+c).join(' · ');
  }
  // 全部完成 → 自动收起，只留一行，给正文让位
  if(!running)g.classList.remove('open');
}

export function resetToolGroup(){ _toolGroup=null; }

export function addToolCall(tc){
  if(!tc)return;
  const existing = tc.id ? els.msgs.querySelector(`[data-tool-id="${CSS.escape(String(tc.id))}"]`) : null;
  if(existing){
    existing.className='msg toolcard'+(tc.status==='running'?' running':' done');
    const stIco=existing.querySelector('.tc-icon');
    if(stIco)stIco.innerHTML=tcIcon(tc.status);
    // 工具名可能后到（先 running 再确认具体工具），图标与底色跟着刷新
    const toolIco=existing.querySelector('.tc-tool');
    if(toolIco){
      toolIco.innerHTML=toolIcon(tc.tool);
      toolIco.className='tc-tool tc-kind-'+toolKind(tc.tool);
    }
    const name=existing.querySelector('.tc-name');
    if(name)name.textContent=tc.tool||'tool';
    const secs=existing.querySelectorAll('.tc-pre');
    if(secs[0])secs[0].textContent=tc.args||'(无参数)';
    if(secs[1])secs[1].textContent=tc.output||(tc.status==='running'?'执行中…':'');
    existing.classList.toggle('open',tc.status==='running');
    // 用卡片自己所在的分组兜底：中途可能已经另起过组，_toolGroup 未必指向它
    const grp=existing.closest('.toolgroup')||_toolGroup;
    if(tc.status==='running'&&grp){grp.classList.add('open');}
    refreshToolGroup(grp);
    return;
  }
  // agent 说完话立刻去调工具 → 那句话是过程话术，不是结论，弱化一级
  const prev=els.msgs.lastElementChild;
  if(prev&&prev.classList&&prev.classList.contains('asst')&&!prev.classList.contains('interim')){
    prev.classList.add('interim');
  }
  if(!_toolGroup||!_toolGroup.isConnected)_toolGroup=openToolGroup();
  _toolGroup.classList.add('open');
  _toolGroup.querySelector('.tg-body').appendChild(buildToolCard(tc));
  refreshToolGroup(_toolGroup);
  scroll();
}

/* ===== 语音朗读（TTS）：后端 /api/tts 生成 mp3 + audio 播放 ===== */
let _novaAudio = null; // 当前播放的 Audio（单例，同一时刻只播一条）

function ttsReset(btn){
  if(btn){ btn.classList.remove('playing'); btn.textContent='🔊'; btn.setAttribute('aria-label','朗读'); btn.title='朗读/停止'; }
}

function toggleTts(btn){
  const at = btn._at;
  // 正在播放 → 停止
  if(btn.classList.contains('playing')){
    if(_novaAudio){ try{ _novaAudio.pause(); }catch(e){} _novaAudio = null; }
    ttsReset(btn);
    return;
  }
  const text = (at && at.textContent) ? at.textContent.replace(/─\s*完成\s*\([^)]*\)\s*─\s*$/, '').trim() : '';
  if(!text){ addErr('没有可朗读的内容'); return; }
  // 调后端生成 mp3
  btn.classList.add('playing');
  btn.textContent='⏳';
  btn.title='生成中…';
  fetch('/api/tts', {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ text }),
  }).then(res=>{
    if(!res.ok) throw new Error('HTTP '+res.status);
    return res.blob();
  }).then(blob=>{
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    _novaAudio = audio;
    audio.onended = ()=>{ URL.revokeObjectURL(url); if(_novaAudio===audio)_novaAudio=null; ttsReset(btn); };
    audio.onerror = ()=>{ URL.revokeObjectURL(url); if(_novaAudio===audio)_novaAudio=null; ttsReset(btn); addErr('语音播放失败'); };
    btn.textContent='🔊';
    btn.title='停止朗读';
    audio.play().catch(()=>{ ttsReset(btn); addErr('语音播放失败'); });
  }).catch(e=>{
    console.error('tts fetch fail', e);
    ttsReset(btn);
    addErr('语音生成失败');
  });
}

export function addErr(t){
  const d=document.createElement('div');d.className='msg error';d.textContent='✗ '+t;
  els.msgs.appendChild(d);scroll();
}

export function addPlan(t){
  const d=document.createElement('div');d.className='msg plan';d.textContent=t;
  els.msgs.appendChild(d);scroll();
}

/* ===== update_plan：可勾选计划清单卡片（每会话一张，原地更新） ===== */
let _planCard=null;
let _planConv=null;
const _planIcon={pending:'○',in_progress:'◐',completed:'●'};
const _planCls={pending:'ps-pend',in_progress:'ps-run',completed:'ps-done'};
export function showPlan(steps,convId){
  if(!els.msgs)return;
  // 换会话或旧卡片已被滚动出视口时重置
  if(_planConv!==convId){_planCard=null;_planConv=convId;}
  if(!_planCard||!_planCard.isConnected){
    _planCard=document.createElement('div');_planCard.className='msg plancard';
    _planCard.innerHTML='<div class="pc-head">📋 任务计划</div><div class="pc-steps"></div>';
    els.msgs.appendChild(_planCard);
  }
  const box=_planCard.querySelector('.pc-steps');
  box.innerHTML='';
  (steps||[]).forEach(s=>{
    const row=document.createElement('div');row.className='pc-step '+(_planCls[s.status]||'ps-pend');
    row.innerHTML='<span class="pc-ico">'+(_planIcon[s.status]||'○')+'</span><span class="pc-t"></span>';
    row.querySelector('.pc-t').textContent=s.title||'';
    box.appendChild(row);
  });
  const doneN=(steps||[]).filter(s=>s.status==='completed').length;
  _planCard.querySelector('.pc-head').textContent='📋 任务计划 '+doneN+'/'+(steps||[]).length;
  scroll();
}
export function resetPlanCard(){_planCard=null;_planConv=null;}

/* ===== Markdown 渲染（流结束后一次性渲染） ===== */
let _mdRendererReady = false;
function ensureMarkdownRenderer(){
  if(_mdRendererReady) return;
  if(!window.marked) return;
  try{
    const R = new window.marked.Renderer();
    R.html = (token) => {
      const s = (typeof token === "string") ? token : (token && token.text ? token.text : "");
      return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
    };
    window.marked.setOptions({ renderer: R, breaks: true, gfm: true });
    _mdRendererReady = true;
  }catch(e){ console.error("marked init failed", e); }
}

export function renderMarkdown(el){
  if(!el) return;
  ensureMarkdownRenderer();
  if(!window.marked) return;
  const raw = el.textContent || "";
  // 分离末尾的 "─ 完成 (...) ─" 标记（endRun 之后追加的）
  const m = raw.match(/(\n─ 完成 \([^)]*\) ─\s*)$/);
  const body = m ? raw.slice(0, m.index) : raw;
  const tail = m ? raw.slice(m.index + 1) : "";
  let html = "";
  try{ html = window.marked.parse(body, { breaks: true, gfm: true }); }
  catch(e){ console.error("marked parse failed", e); return; }
  // 防御：再次整体转义残留的 <script> / on* 事件（marked + renderer.html 已拦截原始 HTML，双保险）
  const wrap = document.createElement("div");
  wrap.innerHTML = html;
  // 视频链接 → 原生播放器（mp4/webm/ogg/mov）
  wrap.querySelectorAll("a").forEach(a => {
    const href = (a.getAttribute("href") || "").trim();
    if (/\.(mp4|webm|ogg|mov)([?#].*)?$/i.test(href)) {
      const v = document.createElement("video");
      v.controls = true; v.preload = "metadata"; v.src = href; v.className = "msgvideo";
      a.replaceWith(v);
    }
  });
  // 图片点击放大
  wrap.querySelectorAll("img").forEach(im => {
    const src = im.getAttribute("src") || "";
    if (src) { im.style.cursor = "zoom-in"; im.onclick = (ev)=>{ ev.stopPropagation(); zoomMedia(src); }; }
  });
  // 代码高亮
  if(window.hljs){
    wrap.querySelectorAll("pre code").forEach(c => {
      try{ window.hljs.highlightElement(c); }catch{}
    });
  }
  el.innerHTML = "";
  el.appendChild(wrap);
  el.style.whiteSpace = ""; // 渲染后清除流式用的 pre-wrap，交给 CSS 排版
  if(tail){
    const t = document.createElement("div");
    t.className = "md-done";
    t.textContent = tail.trim();
    el.appendChild(t);
  }
}

/* ===== 复制按钮 ===== */
function copyText(text){
  if(!text) return;
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).catch(()=>fallbackCopy(text));
  }else{
    fallbackCopy(text);
  }
}
function fallbackCopy(text){
  try{
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }catch(e){ console.error("copy failed", e); }
}
function flashCopied(btn){
  if(!btn) return;
  const old = btn.textContent;
  btn.classList.add("copied");
  btn.textContent = "✓";
  clearTimeout(btn._t);
  btn._t = setTimeout(()=>{
    btn.classList.remove("copied");
    btn.textContent = old;
  }, 800);
}

/* 失败条渲染：实时结束与历史回放共用同一副外观，避免「刷新前后长得不一样」。
   - retry=true（实时）：state.lastAgentPrompt 还在内存，重试按钮可用；
   - retry=false（历史回放）：刷新后 lastAgentPrompt 已丢，绝不渲染一个点了没反应的假按钮，
     只保留失败标记 + 原因。用户要重跑，直接把当时那条 user 消息再发一次即可。 */
export function renderRunFail({reason='',elapsed=null,retry=false}={}){
  const line=document.createElement('div');line.className='runfail';
  const r=reason?String(reason).slice(0,160):'';
  line.innerHTML='✗ 本次任务失败'+(elapsed?'（'+esc(elapsed)+'s）':'')
    +(r?'<span class="rf-reason">'+esc(r)+'</span>':'')
    +(retry?' <button type="button" class="rf-retry">↻ 重试/续跑</button>':'');
  if(retry){
    const btn=line.querySelector('.rf-retry');
    if(btn)btn.onclick=()=>{
      line.remove();
      if(state.lastAgentPrompt){els.input.value=state.lastAgentPrompt;submit();}
    };
  }
  const hist=els.msgs;
  if(hist){hist.appendChild(line);scroll();}
  return line;
}

export function endRun(ok,m){
  hideThinking();
  if(state.cur){const c=state.cur.querySelectorAll('.cursor');c.forEach(x=>x.remove())}
  const rcNum=Number(m&&m.rc);
  const failBar=ok&&rcNum>0&&m.mode!=='discuss'&&m.mode!=='relay'&&m.mode!=='chat';
  // 会渲染失败条时不再补「（没有文本输出）」空气泡：原因、重试都在失败条里，
  // 空泡只会叠噪音（实测截图：工具行+空泡+失败条同屏三连 ✗）
  if(!state.cur&&!failBar&&(!ok||rcNum>0)){
    const txt=(m&&m.reason)?('✗ '+m.reason):(ok?'（没有文本输出）':'（连接中断，未收到输出）');
    state.cur=addAsst(txt,{model:(m&&m.model)||state.currentModel,mode:(m&&m.mode)||'agent',rc:m&&m.rc});
  }
  if(ok&&m.elapsed){const at=state.cur&&state.cur.querySelector('.at');if(at&&at.textContent)at.textContent+=`\n─ 完成 (${m.elapsed}s${m.mode==='agent'?(m.rc===0?'':'，失败'):''}) ─`;}
  if(state.cur){const at=state.cur.querySelector('.at');if(at)renderMarkdown(at);}
  // 失败收尾条：成败一眼可见，失败原因直接给出，一键重试
  if(failBar){
    // 原因如果和刚打出的 ✗ 工具行是同一段话就不重复展示（启动失败类场景两者必然相同）
    let reason=m.reason?String(m.reason).slice(0,160):'';
    if(reason){
      try{
        const tools=els.msgs.querySelectorAll('.msg.tool');
        const last=tools.length?tools[tools.length-1].textContent:'';
        if(last&&last.includes(reason.slice(0,40)))reason='';
      }catch(e){}
    }
    // 实时结束：state.lastAgentPrompt 还在内存里，重试按钮可用。
    renderRunFail({ reason, elapsed:m.elapsed, retry:true });
  }
  state.cur=null;
  state.running=false;els.send.innerHTML='➤';setStat('已连接','live');
  state.multiMode=false;state.openBubbles={};
}

/* ===== 发送 ===== */
function autoGrow(){els.input.style.height='auto';els.input.style.height=Math.min(els.input.scrollHeight,240)+'px'}

/* 放大输入框：弹出大编辑弹窗，支持 / 快捷指令与回车发送，能力等同主输入框 */
let expandDraft = null;  // 非 null 表示当前在大编辑弹窗，值为弹窗内容

function openExpandModal(placeholder){
  openModal('✏️ 放大输入',
    '<div class="bigedithost"><textarea id="bigEdit" class="bigedit" placeholder="'+esc(placeholder||'输入任务，/ 调快捷指令，回车发送…')+'">'+esc(expandDraft)+'</textarea></div>',
    '<button class="btn-primary" id="bigEditOk">确定</button>');
  const big=document.getElementById('bigEdit');
  if(big){
    big.focus();try{big.setSelectionRange(big.value.length,big.value.length)}catch(e){}
    // 输入 / 调快捷指令（同主输入框）：/ 前缀实时过滤，非 / 文本自动收起
    big.addEventListener('input',()=>{
      const m=big.value.match(/^\/(\S*)$/);
      if(m&&!state.skillPickerOpen)openSkillPicker(()=>{if(expandDraft!==null)openExpandModal();},m[1]);
      else if(m&&state.skillPickerOpen)syncSkillPicker(m[1]);
      else if(!m&&state.skillPickerOpen)closeSkillPicker();
    });
    // 回车发送（Shift+回车换行）
    big.addEventListener('keydown',e=>{
      if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();confirmExpand();}
    });
  }
  const ok=document.getElementById('bigEditOk');
  if(ok)ok.onclick=confirmExpand;
}
function confirmExpand(){
  const v=document.getElementById('bigEdit').value;
  expandDraft=null;
  els.input.value=v;
  autoGrow();
  syncDiscussBar(v);
  closeModal();
  els.input.focus();
}
export function setExpandTarget(value, placeholder){
  if(expandDraft!==null){
    expandDraft=value;
    openExpandModal(placeholder);
  }else{
    els.input.value=value;
    if(placeholder)els.input.placeholder=placeholder;
    autoGrow();els.input.focus();
  }
}
function expandInput(){
  expandDraft=els.input.value;
  openExpandModal();
}

/* 当前模型是否支持图片（canImage 字段） */
export function currentModelCanImage(){
  const m=state.models.find(mm=>mm.id===state.currentModel);
  return !!(m&&m.canImage);
}

function renderFilePreview(){
  const box=document.getElementById('filePreview');
  if(!box)return;
  box.innerHTML='';
  state.pendingFiles.forEach((f,i)=>{
    const chip=document.createElement('span');chip.className='fchip';
    chip.innerHTML='<span class="fname"></span><button class="fx" title="移除">×</button>';
    chip.querySelector('.fname').textContent='📄 '+f.name+' ('+Math.max(1,Math.round(f.size/1024))+'KB)';
    chip.querySelector('.fx').onclick=()=>{state.pendingFiles.splice(i,1);renderFilePreview()};
    box.appendChild(chip);
  });
  box.style.display=state.pendingFiles.length?'flex':'none';
}
function clearPendingFiles(){state.pendingFiles=[];renderFilePreview();}

function clearPendingImages(){
    state.pendingImages=[];
    renderImgPreview();
  }
  function clearPendingVideos(){
    state.pendingVideos=[];
    renderVidPreview();
  }

export async function submit(){
  if(state.running){sendStop();return;}
  const q=els.input.value.trim();
  const hasImg=state.pendingImages.length>0;
  const hasVideo=state.pendingVideos.length>0;
  if(!q&&!hasImg&&!hasVideo)return;
  const groupAct=state.curGroupAgents&&state.curGroupAgents.length?state.curGroupAgents:null;
  if(groupAct)hideDiscussBar();
  const dm = groupAct ? q.match(/^(?:大家讨论|讨论|@所有人)[:：]\s*(.*)$/) : null;
  const discussQ = dm ? (dm[1]||'').trim() : null;

  // 图片：多模态直传。内核模型（DeepSeek V4.1 Flash）实测支持视觉，
  // 把 base64 随 payload.images 直接送进去，让模型真正「看见」像素。
  // 不再降级成 /uploads 链接文字——那只是把附件名塞进 prompt，模型看不到图。
  let imgAttachText='';
  const imgDataB64=[];
  if(hasImg){
    if(groupAct){addErr('群聊暂不支持图片，请用普通对话');clearPendingImages();return;}
    for(const img of state.pendingImages){
      const dataB64=(img.dataUrl||'').split(',')[1];
      if(!dataB64){continue;}
      imgDataB64.push(dataB64);
    }
    if(!imgDataB64.length)addErr('图片读取失败，请重试');
  }

  // 任意文件：文本类小文件直接读内容注入 prompt；其余上传后带绝对路径（内核 shell/view_image 可读）
  let fileAttachText='';
  if(state.pendingFiles.length){
    if(groupAct){addErr('群聊暂不支持文件附件，请用普通对话');clearPendingFiles();return;}
    for(const f of state.pendingFiles){
      const isTexty=/\.(txt|md|json|csv|tsv|log|ya?ml|xml|html?|css|js|mjs|cjs|ts|jsx|tsx|py|java|kt|go|rs|c|h|cpp|hpp|cs|php|rb|sh|bat|cmd|ps1|sql|ini|conf|toml|env|vue|svelte)$/i.test(f.name)||f.file.type.startsWith('text/');
      try{
        if(isTexty&&f.size<256*1024){
          const text=await f.file.text();
          fileAttachText+='\n[附件文件: '+f.name+"]\n```\n"+text.slice(0,60000)+"\n```";
        }else{
          const dataB64=await new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result.split(',')[1]);r.onerror=rej;r.readAsDataURL(f.file)});
          const r=await api.upload(f.name,dataB64,f.file.type||'application/octet-stream');
          if(r&&r.url)fileAttachText+='\n[附件文件已上传: '+r.url+' · '+f.name+' · '+(f.size?Math.round(f.size/1024):'?')+'KB — 需要内容时用 shell 或 view_image 按该路径读取]';
          else addErr('文件上传失败：'+f.name);
        }
      }catch(err){addErr('文件处理出错 '+f.name+'：'+(err&&err.message||err));}
    }
    clearPendingFiles();
  }

  addUser((hasImg||hasVideo)?{text:q,hasImage:hasImg,images:state.pendingImages.map(i=>i.dataUrl),videos:state.pendingVideos.map(v=>v.url)}:q);
  els.input.value='';autoGrow();
  state.running=true;els.send.innerHTML='…';
  showThinking(state.curOrchestrate?'正在拆解任务…':groupAct?(discussQ!==null?'群聊讨论中…':'群聊接话中…'):'正在思考…');
  let payload;
  if(state.curOrchestrate){
    // 编排与普通发送共用消息、附件和运行状态流程，避免提前 return 造成状态不一致
    setStat('编排中','busy');
    payload={
      type:'orchestrate',prompt:q+imgAttachText,convId:state.currentConv,
      brain:(()=>{try{return localStorage.getItem('nova-brain')||''}catch{return ''}})(),
      execs:['nova-kernel'],
    };
  }else if(groupAct){
    const deep = discussQ !== null;
    setStat(deep?'群聊讨论中':'群聊接话中','');
    const rounds = deep ? (state.curGroupRounds||2) : 1;
    payload={type:'discuss',agents:['nova-kernel'],prompt:deep?discussQ:q,rounds,convId:state.currentConv};
    hideDiscussBar();
  }else{
    // 单执行器阶段：任何输入都固定交给 Nova 内核，不再挑选、不再降级。
    setStat('发送中','');
    payload={type:'run',prompt:q+imgAttachText,model:'nova-kernel',convId:state.currentConv};
    state.lastAgentPrompt=q; // 失败重试条直接复用这条 prompt
    if(state.pendingSkill){payload.skill=state.pendingSkill;state.pendingSkill=null;}
  }
  // 图片 base64 直传：内核把它组装成 image_url 多模态消息，模型真能看见。
  // 编排/讨论路径目前只收 prompt，图片仍走不通——在那两条路径上退回链接文字。
  if(imgDataB64.length){
    if(payload.type==='run')payload.images=imgDataB64;
    else payload.prompt=(payload.prompt||'')+'\n[图片无法在此模式直传，共 '+imgDataB64.length+' 张]';
  }
  if(hasVideo){
    const vtxt=state.pendingVideos.map(v=>'\n[附件视频: '+v.url+' · '+v.name+']').join('\n');
    if(payload.content&&Array.isArray(payload.content))payload.content.push({type:'text',text:vtxt});
    else payload.prompt=(payload.prompt||'')+vtxt;
  }
  if(fileAttachText){
    if(payload.content&&Array.isArray(payload.content))payload.content.push({type:'text',text:fileAttachText});
    else payload.prompt=(payload.prompt||'')+fileAttachText;
  }
  if(hasImg)clearPendingImages();
  clearPendingFiles();
  clearPendingVideos();
  if(state.ws&&state.ws.readyState===1){state.ws.send(JSON.stringify(payload))}
  else{enqueue(payload);}
}

/* ===== 图片选择 / 预览 / 压缩 ===== */
function readAsDataURL(file){
  return new Promise((resolve,reject)=>{
    const r=new FileReader();
    r.onload=()=>resolve({dataUrl:r.result,name:file.name});
    r.onerror=()=>reject(new Error('文件读取失败'));
    r.readAsDataURL(file);
  });
}

/* 把图片按最长边 maxSide 缩放并导出 JPEG；用于压缩大图 */
function compressImage(file,maxSide,quality){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>{
      const img=new Image();
      img.onload=()=>{
        let w=img.width,h=img.height;
        if(w>maxSide||h>maxSide){
          if(w>=h){h=Math.round(h*maxSide/w);w=maxSide;}
          else{w=Math.round(w*maxSide/h);h=maxSide;}
        }
        const c=document.createElement('canvas');
        c.width=w;c.height=h;
        const ctx=c.getContext('2d');
        ctx.drawImage(img,0,0,w,h);
        const dataUrl=c.toDataURL('image/jpeg',quality);
        resolve({dataUrl,name:file.name,w,h,compressed:true});
      };
      img.onerror=()=>reject(new Error('图片解码失败'));
      img.src=reader.result;
    };
    reader.onerror=()=>reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

/* 计算 dataURL(base64) 实际字节数 */
function approxBytes(dataUrl){
  const i=dataUrl.indexOf(',');
  const b64=i>=0?dataUrl.slice(i+1):dataUrl;
  return Math.floor(b64.length*3/4);
}

export function renderImgPreview(){
  const c=els.imgPreview;
  if(!c)return;
  if(!state.pendingImages.length){c.style.display='none';c.innerHTML='';return;}
  c.style.display='flex';
  c.innerHTML=state.pendingImages.map((img,i)=>
    `<div class="imgthumb"><img alt="" src="${img.dataUrl}"><button type="button" class="imgx" data-rm="${i}" title="移除">✕</button></div>`
  ).join('');
  c.querySelectorAll('.imgx').forEach(b=>{
    b.onclick=()=>{
      const i=parseInt(b.dataset.rm,10);
      if(i>=0&&i<state.pendingImages.length){state.pendingImages.splice(i,1);renderImgPreview();}
    };
  });
}

export function renderVidPreview(){
  const c=els.vidPreview;
  if(!c)return;
  if(!state.pendingVideos.length){c.style.display='none';c.innerHTML='';return;}
  c.style.display='flex';
  c.innerHTML=state.pendingVideos.map((v,i)=>
    `<div class="vidthumb"><video muted preload="metadata" src="${v.url}"></video><span class="vidname">${esc(v.name)}</span><button type="button" class="imgx" data-rm="${i}" title="移除">✕</button></div>`
  ).join('');
  c.querySelectorAll('.imgx').forEach(b=>{
    b.onclick=()=>{
      const i=parseInt(b.dataset.rm,10);
      if(i>=0&&i<state.pendingVideos.length){state.pendingVideos.splice(i,1);renderVidPreview();}
    };
  });
}

/* 根据当前模型刷新附件按钮可用性（图片不支持的模型,附件按钮仍可发视频） */
/* 附件按钮始终可用（视频任何模型都能发）；图片是否支持单独判断 */
export function updateImgBtnState(){
  if(!els.attachBtn)return;
  // 单模式下附件一律走上传，auto 与手动选执行器行为一致；只保留群聊限制
  const ok = !!(state.curGroupAgents&&state.curGroupAgents.length) ? false : true;
  els.attachBtn.disabled=!ok;
  els.attachBtn.title=ok?'添加图片或视频':'当前模式不支持附件';
}

/* ===== 首屏空状态 =====
   原来这里只有一行灰字「输入任务即可开始」，打开就是一片空白，既不知道该问什么，
   也看不出这个工具能干什么。改成：一枚徽标 + 一句话定位 + 四张可点的起点卡。
   点卡片把提示词填进输入框（不直接发送），用户还能改。 */
const SUGGEST=[
  {ic:'read',t:'看懂这个项目',d:'读懂目录与启动方式',
   p:'先读一下这个项目的 README 和目录结构，用几句话讲清楚它是干什么的、怎么启动、关键目录分别放什么。'},
  {ic:'edit',t:'改一处样式',d:'挑一处观感做改进',
   p:'看一下当前界面，挑一处最影响观感的样式做改进，改完告诉我改了哪个文件、为什么这么改。'},
  {ic:'check',t:'跑一遍检查',d:'语法检查与测试',
   p:'跑一遍这个项目的检查与测试，把失败项按严重程度列出来。先不要改代码，只要结论。'},
  {ic:'sparkle',t:'写个小工具',d:'从想法到能跑的脚本',
   p:'我想写一个小工具，先给我方案和文件结构，我确认之后你再动手写代码。'},
];

function emptyStateHTML(){
  return '<div class="nx-empty" id="welcome">'
    +'<div class="nx-es-mark">'+icon('sparkle')+'</div>'
    +'<h1 class="nx-es-title">今天做点什么</h1>'
    +'<p class="nx-es-sub">全部任务由 Nova 内核执行 —— 需要读文件、跑命令、查网络时会直接动手，危险操作前会先问你。</p>'
    +'<div class="nx-es-grid">'
    + SUGGEST.map((s,i)=>'<button class="nx-es-card" type="button" data-i="'+i+'">'
        +'<span class="nx-es-ico">'+icon(s.ic)+'</span>'
        +'<span class="nx-es-t">'+esc(s.t)+'</span>'
        +'<span class="nx-es-d">'+esc(s.d)+'</span>'
        +'<span class="nx-es-go">'+icon('arrow')+'</span>'
      +'</button>').join('')
    +'</div>'
    +'<div class="nx-es-hint"><kbd>/</kbd> 调技能<i>·</i><kbd>Enter</kbd> 发送<i>·</i><kbd>Shift</kbd>+<kbd>Enter</kbd> 换行</div>'
    +'</div>';
}

function bindEmptyState(){
  const box=els.msgs.querySelector('.nx-empty');
  if(!box)return;
  box.querySelectorAll('.nx-es-card').forEach(b=>{
    b.onclick=()=>{
      const s=SUGGEST[Number(b.dataset.i)];
      if(!s)return;
      els.input.value=s.p;
      els.input.dispatchEvent(new Event('input'));
      els.input.focus();
      const n=els.input.value.length;
      try{els.input.setSelectionRange(n,n)}catch(_){}
    };
  });
}

/** 空白会话 / 首屏用：铺一屏起点卡。有消息时不要调用。 */
export function showEmptyState(){
  if(!els.msgs)return;
  els.msgs.innerHTML=emptyStateHTML();
  bindEmptyState();
}
// 调试/回归用：控制台或截图脚本可直接铺空状态（沿用 window.__nova_state 的惯例）
window.__novaShowEmpty=showEmptyState;

export function initChat(){
  showEmptyState();
  els.send.onclick=submit;
  // 编排模式切换按钮：点击切换 state.curOrchestrate + 高亮样式
  const orchBtn=document.getElementById('orchBtn');
  if(orchBtn)orchBtn.onclick=()=>{
    state.curOrchestrate=!state.curOrchestrate;
    orchBtn.classList.toggle('on',state.curOrchestrate);
  };
  // 长跑模式：给一个目标，agent 多轮自主推进，每轮自动 commit 并报备到当前会话
  const longrunBtn=document.getElementById('longrunBtn');
  if(longrunBtn)longrunBtn.onclick=async()=>{
    if(!state.currentConv){ alert('先打开一个会话再启动长跑'); return; }
    const goal=prompt('长跑目标（agent 会多轮自主推进、每轮自动 commit、在此实时报备）：');
    if(!goal||!goal.trim())return;
    try{
      const r=await fetch('/api/longrun/start',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({convId:state.currentConv,goal:goal.trim(),
          model:'nova-kernel'})});
      const j=await r.json();
      if(!j.ok)alert('长跑启动失败：'+(j.error||'未知错误'));
    }catch(e){ alert('长跑启动失败：'+e.message); }
  };
  const expandBtn=document.getElementById('expandBtn');
  if(expandBtn)expandBtn.onclick=expandInput;
  els.input.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();submit()}});
  els.input.addEventListener('input',autoGrow);
  els.input.addEventListener('input',()=>{
    const m=els.input.value.match(/^\/(\S*)$/);
    if(m&&!state.skillPickerOpen)openSkillPicker(null,m[1]);
    else if(m&&state.skillPickerOpen)syncSkillPicker(m[1]);
    else if(!m&&state.skillPickerOpen)closeSkillPicker();
  });
  els.input.addEventListener('input',()=>syncDiscussBar(els.input.value));
  const discussRounds=document.getElementById('discussRounds');
  if(discussRounds)discussRounds.addEventListener('click',e=>{
    const o=e.target.closest('.ropt');if(!o)return;
    const r=parseInt(o.dataset.r)||2;
    state.curGroupRounds=r;
    discussRounds.querySelectorAll('.ropt').forEach(x=>x.classList.remove('on'));
    o.classList.add('on');
  });

  // 附件按钮：合并图片+视频上传（点击打开系统选择器,按类型自动分流）
  if(els.attachBtn&&els.attachInput){
    els.attachBtn.onclick=()=>{
      if(els.attachBtn.disabled){addErr('当前模式不支持附件');return;}
      els.attachInput.value=''; // 允许重选同一文件
      els.attachInput.click();
    };
    els.attachInput.onchange=async e=>{
      const files=Array.from(e.target.files||[]);
      for(const file of files){
        const isVid=/^(video\/)/.test(file.type||'')||/\.(mp4|webm|mov|ogg|ogv|m4v)$/i.test(file.name||'');
        if(isVid){
          if(file.size>80*1024*1024){addErr('视频过大（>80MB），请压缩后重试：'+file.name);continue;}
          try{
            const {dataUrl}=await readAsDataURL(file);
            const dataB64=dataUrl.slice(dataUrl.indexOf(',')+1);
            const r=await api.upload(file.name,dataB64,file.type||'video/mp4');
            if(r&&r.url)state.pendingVideos.push({url:r.url,name:file.name});
            else addErr('视频上传失败');
          }catch(err){addErr('视频上传出错：'+(err&&err.message||err));}
        }else if(file.type&&file.type.startsWith('image/')){
          try{
            let item;
            if(file.size>4*1024*1024){
              // 超过 4MB 先尝试压缩到 1024px 以内 JPEG
              item=await compressImage(file,1024,0.82);
              if(approxBytes(item.dataUrl)>2*1024*1024){addErr('图片过大：'+file.name);continue;}
            }else{
              item=await readAsDataURL(file);
            }
            state.pendingImages.push(item);
          }catch(err){addErr('图片处理失败：'+(err&&err.message||err));}
        }else{
          // 任意文件：文本类小文件直接注入内容，其余上传后带路径（内核可 shell/view_image 读取）
          if(file.size>15*1024*1024){addErr('文件过大（>15MB）：'+file.name);continue;}
          state.pendingFiles.push({file,name:file.name,size:file.size});
        }
      }
      renderImgPreview();
      renderVidPreview();
      renderFilePreview();
      e.target.value='';
    };
  }
  updateImgBtnState();
}
