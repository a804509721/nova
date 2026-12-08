/* ===== 聊天渲染 + 视图切换 + 发送 ===== */
import { state, els } from '../state.js';
import { api } from '../api.js';
import { esc, agentColor, agentAvatar, agentAvatarClass } from '../utils.js';
import { icon, toolIcon, toolKind } from '../icons.js';
import { dockAddLine, dockToolCall, dockShowPlan, dockResetPlan, bindDock, setDockOpen } from './rundock.js';
import { openModal, closeModal } from '../modal.js';
import { loadConvs, openConv, renderModelSel, buildSheet } from './conv.js';
import { loadFiles } from './files.js';
import { showSettingsMenu } from './settings.js';
import { loadNotifs, renderNotifs } from './notif.js';
import { loadSkills, loadHermesSkills, openSkillPicker, syncSkillPicker, closeSkillPicker } from './skills.js';
import { loadTasks } from './tasks.js';
import { loadMemory } from './memory.js';
import { loadUsage } from './usage.js';
import { loadEvents } from './events.js';
import { loadRuntime } from './runtime.js';
import { loadChannels } from './channels.js';
import { initCanvas, loadCanvas } from './canvas.js';
import { connect, enqueue, sendStop } from '../ws.js';
import { maybeShowOnboarding } from './onboarding.js';

/* ===== 视图切换 ===== */
export function switchView(name){
  // 终端是聊天内的抽屉，不属于主视图切换；任何主视图切换都收起它
  const vt=document.getElementById('viewTerm');
  if(vt)vt.classList.remove('active');
  const VIEWS=['Chat','Settings','Files','Library','Canvas','Apps','Tasks','Memory','Skills','Mcp','Usage','Events','Runtime','Channels'];
  VIEWS.forEach(v=>{const el=document.getElementById('view'+v); if(el)el.classList.toggle('active',v===name);});
  const _tm={Chat:'Chat',Tasks:'Tasks',Files:'Files',Library:'Library',Apps:'Apps',Settings:'Settings',Memory:'Memory',Canvas:'Canvas',Skills:'Skills',Mcp:'Mcp',
    Usage:'Usage',Events:'Events',Runtime:'Runtime',Channels:'Channels'};
  document.querySelectorAll('.tabitem').forEach(t=>t.classList.toggle('on', _tm[name]===t.dataset.v));
  if(name==='Files')loadFiles(els.fileHead.dataset.cwd||'');
  if(name==='Settings')showSettingsMenu();
  if(name==='Tasks')loadTasks();
  if(name==='Memory')loadMemory();
  if(name==='Canvas'){ initCanvas(); loadCanvas(); }
  // 四个新页：数据都来自已有 /api/*，进页面才拉
  if(name==='Usage')loadUsage();
  if(name==='Events')loadEvents();
  if(name==='Runtime')loadRuntime();
  if(name==='Channels')loadChannels();
}

/* ===== 聊天渲染 ===== */
export function scroll(){els.msgs.scrollTop=els.msgs.scrollHeight}
/* 图片/视频是异步撑开的：刚插入那一刻高度为 0，紧随的 scroll() 只能滚到「旧底部」，
   等它解码完（实测 900x900 截图撑开 260px）就把新气泡顶到视野外，看着像消息没发出去。
   这里在媒体加载完成后补一次跟随；用户主动上滑翻历史时不打扰。 */
let _userHold=false;
function bindFollow(){
  if(!els.msgs||els.msgs.dataset.follow)return;
  els.msgs.dataset.follow='1';
  els.msgs.addEventListener('wheel',()=>{_userHold=true;},{passive:true});
  els.msgs.addEventListener('touchmove',()=>{_userHold=true;},{passive:true});
  els.msgs.addEventListener('scroll',()=>{
    if(els.msgs.scrollHeight-els.msgs.scrollTop-els.msgs.clientHeight<=8)_userHold=false;
  },{passive:true});
}
export function followMedia(root){
  bindFollow();
  const list=root&&root.querySelectorAll?root.querySelectorAll('img,video'):[];
  list.forEach(el=>{
    const again=()=>{ if(!_userHold) scroll(); };
    if(el.tagName==='IMG'){
      if(el.complete&&el.naturalWidth)return;
      el.addEventListener('load',again,{once:true});
      el.addEventListener('error',again,{once:true});
    }else{
      el.addEventListener('loadedmetadata',again,{once:true});
      el.addEventListener('error',again,{once:true});
    }
  });
}
/** 有真实消息进来时收掉首屏起点卡，否则它会挂在第一条消息上面 */
function clearEmptyState(){
  const e=els.msgs&&els.msgs.querySelector('.nx-empty');
  if(e)e.remove();
}
// 状态栏版本标记：改完前端到底有没有生效，肉眼就能判断（老代码没有这个后缀）。
// 同时写一份到 window.__novaStat / console，方便远程排障。
// 2026-12：版本号不再挂在状态文字后面（"已连接 · md1" 在全屏态下是唯一的噪音，
// 也容易被误读成乱码），改挂 title —— hover 能看，window.__novaUI 照旧。
const UI_VER = 'md1';
export function setStat(t,cls){
  els.stat.textContent = t;
  els.stat.title = (t === '已连接') ? '界面版本 ' + UI_VER : '';
  els.dot.className='dot '+(cls||'');
  if (typeof window !== 'undefined') window.__novaUI = UI_VER;
}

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

// 工具密集的长任务：进度气泡原地更新步数，别一收到工具消息就删。
// 原来 tool/tool_call 一到就 hideThinking()，50 次工具调用的气泡刚建就被抹，
// 用户盯着空白正文 12 分钟以为死机（原话「你煞笔 不回复了」）。
// 只报步数、不报工具名——既不啰嗦，又能看出还在动。
export function setProgressLabel(label){
  if(!state.thinkingEl){showThinking(label);return;}
  const tl=state.thinkingEl.querySelector('.tl');
  if(tl)tl.textContent=String(label||'').slice(0,40);
}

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
  // 内核注入的浏览器截图（[用户提供的图片：./.nova/screenshots/xxx.png]）原本
  // 渲染成一条完整用户气泡，把对话切得稀碎。改成折叠小卡片：默认一行标题，
  // 点开才看画面，既不打断阅读又随时可查。用原生 details，零额外状态。
  const raw = typeof content === 'string' ? content : '';
  const shotM = raw.match(/^\[用户提供的图片：(.+?)\]\s*$/);
  if (shotM) {
    const path = shotM[1].trim();
    const fname = path.split('/').pop().replace(/^shot-/, 'shot·');
    const url = '/api/files/download?path=' + encodeURIComponent(path) + '&inline=1' +
                '&token=' + encodeURIComponent(window.NOVA_TOKEN || '');
    clearEmptyState();
    const card = document.createElement('details');
    card.className = 'shot-fold';
    const sum = document.createElement('summary');
    sum.textContent = '🖼 浏览器截图 · ' + fname.slice(0, 28);
    const body = document.createElement('div');
    body.className = 'shot-fold-body';
    const im = document.createElement('img');
    im.src = url; im.alt = '浏览器截图'; im.loading = 'lazy';
    im.onclick = (ev) => { ev.stopPropagation(); zoomMedia(url); };
    body.appendChild(im);
    card.appendChild(sum); card.appendChild(body);
    els.msgs.appendChild(card); scroll();
    return card;
  }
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
    const im=document.createElement('img');im.className='uimg';im.src=u;im.loading='eager';im.decoding='async';im.alt='';
    im.onclick=(ev)=>{ev.stopPropagation();zoomMedia(u);};
    bd.appendChild(im);
  });
  (videos||[]).forEach(u=>{
    const vd=document.createElement('video');vd.className='msgvideo';vd.src=u;vd.controls=true;vd.preload='metadata';vd.playsInline=true;
    bd.appendChild(vd);
  });
  d.appendChild(bd);
  del.onclick=(ev)=>{ev.stopPropagation();deleteMsg(d,del);};
  els.msgs.appendChild(d);scroll();followMedia(d);return d;
}

export function addAsst(t,meta){
  clearEmptyState();
  // 续段：上一段原本被 addToolCall 标成 interim（过程话术，灰斜体），
  // 现在它是同一段话的开头，撤销弱化，两半同一个字色。
  if(meta&&meta.cont){
    try{
      let p=els.msgs.lastElementChild;
      while(p&&!(p.classList&&p.classList.contains('asst'))) p=p.previousElementSibling;
      if(p) p.classList.remove('interim');
    }catch{}
  }
  const d=document.createElement('div');d.className='msg asst'+(meta&&meta.mode==='diff'?' diffmsg':'')+(meta&&meta.mode==='summary'?' mode-summary':'')+((meta&&meta.cont)?' cont':'');
  d.dataset.i = state.msgSeq++;
  const mid=meta&&meta.model?meta.model:(state.currentModel||'');
  const mname=meta&&meta.model?((state.models.find(mm=>mm.id===meta.model)||{}).name||''):((state.models.find(mm=>mm.id===state.currentModel)||{}).name||'');
  // 模式徽章：原来是一个裸 emoji（🔗/💬/干/📝/📋）跟在模型名后面，
  // emoji 在不同字体里基线乱飘，深色下还发白。改成「线性图标 + 小字」的实体徽章。
  const MODE_TAG={relay:['network','接力'],discuss:['chat','讨论'],agent:['zap','执行'],diff:['edit','改动'],task:['report','任务'],summary:['check','小结']};
  const mt=MODE_TAG[meta&&meta.mode]||null;
  const tag=mt?' <span class="mtag mt-'+(meta&&meta.mode)+'">'+icon(mt[0])+mt[1]+'</span>':'';
  const ttsBtnHTML = '<button class="ttsbtn" type="button" title="朗读/停止" aria-label="朗读">'+icon('volume')+'</button>';
  const delBtnHTML = '<button class="delbtn" type="button" title="删除消息" aria-label="删除消息">'+icon('close')+'</button>';
  d.innerHTML=`<div class="hd"><span class="av ${agentAvatarClass(mid)}">${esc(agentAvatar(mid))}</span><span class="m ${agentColor(mid)}">${esc(mname)}${tag}</span>${delBtnHTML}<button class="cpbtn" type="button" title="复制消息" aria-label="复制消息">${icon('copy')}</button>${ttsBtnHTML}</div><div class="at"></div>`;
  const atEl0=d.querySelector('.at');atEl0.textContent=t||'';atEl0.style.whiteSpace='pre-wrap';
  if(meta&&meta.elapsed){const mm=d.querySelector('.at');mm.textContent+=(mm.textContent?'\n':'')+'─ 完成 ('+meta.elapsed+'s,'+(meta.rc===0?'成功':'失败')+') ─'}
  const at=d.querySelector('.at');
  // 改动消息默认折起来：它是一张几十行的 stat 表 + 每文件按钮，展开就把正文压满，
  // 结论反而看不见。一行标题 + 「点开查看全部」就够，细节右栏「改动」卡里也有。
  if(meta&&meta.mode==='diff'){
    d.classList.add('folded');
    d.addEventListener('click',ev=>{
      if(ev.target.closest('button'))return;   // 点按钮不折叠
      d.classList.toggle('folded');
    });
  }
  const btn=d.querySelector('.cpbtn');
  btn.onclick=(ev)=>{ev.stopPropagation();copyText(at.textContent||'');flashCopied(btn);};
  const ttsBtn=d.querySelector('.ttsbtn');
  if(ttsBtn){ ttsBtn._at=at; ttsBtn.onclick=(ev)=>{ev.stopPropagation();toggleTts(ttsBtn);}; }
  const delBtn=d.querySelector('.delbtn');
  if(delBtn){ delBtn.onclick=(ev)=>{ev.stopPropagation();deleteMsg(d,delBtn);}; }
  if(at&&meta&&meta.mode){embedAgentMedia(at,t,meta);}
  if(meta&&meta.mode==='diff'){renderChangesCard(d.querySelector('.at'));}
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

/* agent 回复里提到本地视频/图片文件名时，自动在对话里附加可看/可播放的媒体。
   两个历史坑，都在这函数里：
   1) 以前 append 到 `.at`（markdown 正文容器）。流式每来一个 token 都执行
      `el.innerHTML = html`，收尾的 renderMarkdown 再来一次 —— 探测回来刚挂上的
      <video> 当场被冲掉。用户看到的就是「只有一行路径，刷新后才冒出播放器」
      （模型自己都学会了写「刷新后会出现播放器」来绕）。现在挂到 `.msg`，
      renderMarkdown 只重写 `.at` 的 innerHTML，动不到这里。
   2) 视频/图片分支里写的是 return，只认第一个候选。改成 continue，一条回复里
      提到多个产物时全都挂上（上限 MAX_MEDIA，防一条消息堆出十几个播放器）。 */
const _MEDIA_MAX = 4;
const _mediaMounted = new WeakMap();   // host -> Set(src)，同一容器内不重复挂
async function embedAgentMedia(at, text, meta){
  if(!at||!text)return;
  // 挂在 .at 外面：正文容器会被反复重写，附属媒体不能跟它一起陪葬
  const host = at.parentElement || at;
  const re=/(?:[^\s'\"`：:，。！？、；（）【】\/\\]+[\/\\])?([^\s'\"`：:，。！？、；（）【】\/\\]{1,120})\.(mp4|webm|mov|ogg|ogv|m4v|png|jpe?g|gif|webp)/gi;
  const cands=[];let m;
  while((m=re.exec(text))){ const full=(m[0]||'').trim(); if(full) cands.push(full); if(m[1]){ const baseOnly=m[1]+'.'+m[2]; if(baseOnly!==full) cands.push(baseOnly); } }
  if(!cands.length)return;
  let mounted=_mediaMounted.get(host);
  if(!mounted){ mounted=new Set(); _mediaMounted.set(host, mounted); }
  const tok=(window.NOVA_TOKEN?'&token='+encodeURIComponent(window.NOVA_TOKEN):'');
  for(const base of cands){
    if(mounted.size>=_MEDIA_MAX) break;
    if(mounted.has(base)) continue;
    try{
      const src='/api/raw?path='+encodeURIComponent(base)+tok;
      const r=await fetch(src);
      if(!r.ok)continue;
      const ct=(r.headers.get('Content-Type')||'').toLowerCase();
      if(ct.startsWith('video/')){
        const v=document.createElement('video');
        v.className='msgvideo';v.controls=true;v.preload='metadata';v.playsInline=true;
        v.src=src;host.appendChild(v);mounted.add(base);scroll();
      } else if(ct.startsWith('image/')){
        const im=document.createElement('img');
        im.className='uimg';im.src=src;im.loading='lazy';im.alt='';im.style.cursor='zoom-in';
        im.onclick=(ev)=>{ev.stopPropagation();zoomMedia(src);};
        host.appendChild(im);mounted.add(base);scroll();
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

/* 判断一个链接指向的是不是视频。
   两种形式都要认：
   1) 普通直链：.../xxx.mp4（可带 ?query）
   2) 签名预览链：/api/files/preview?p=<编码后的路径>&exp=..&sig=..
      —— 这种 URL 结尾是 &sig=..., 扩展名藏在 p 参数里，只按结尾判断会漏，
      表现就是"模型给了视频链接，聊天里却只显示一行字"。 */
function _isVideoHref(href){
  const h = String(href || '').trim();
  if (!h) return false;
  if (/\.(mp4|webm|ogg|mov|m4v)([?#].*)?$/i.test(h)) return true;
  const RE = /\.(mp4|webm|ogg|mov|m4v)$/i;
  // preview 和 download 两条文件链都要认：路径都藏在参数里，结尾是 &sig= 或 &token=，
  // 只按结尾判断会漏 —— 表现就是「模型给了视频链接，聊天里却只有一行字」。
  if (/\/api\/files\/(preview|download)\b/i.test(h)) {
    try {
      const u = new URL(h, location.origin);
      const p = u.searchParams.get('p') || u.searchParams.get('path') || '';
      let dec = p;
      try { dec = decodeURIComponent(p); } catch {}
      if (RE.test(dec)) return true;
    } catch {}
    // URL 解析失败也兜一层：直接把 p=... 到下一个 & 之间抠出来看扩展名
    const m = h.match(/[?&](?:p|path)=([^&]*)/i);
    if (m) {
      let dec = m[1];
      try { dec = decodeURIComponent(dec); } catch {}
      if (RE.test(dec)) return true;
    }
  }
  return false;
}

/* 视频要放进 <video> 就必须是 inline 响应：inline=0 时服务端回
   Content-Disposition: attachment，浏览器一律当下载处理，播放器是个黑框点不动。
   模型或旧链接给的 &inline=0 在这里就地改掉。 */
function _forceInline(href){
  const h = String(href || '');
  if (!/\/api\/files\/(preview|download)\b/i.test(h)) return h;
  if (!/[?&]inline=0(?:&|$)/i.test(h)) return h;
  return h.replace(/([?&])inline=0(?=&|$)/i, '$1inline=1');
}

/* 把正文里的视频链接换成原生播放器。
   只给 renderMarkdown（收尾 / 历史回放 / 切会话回来）用，流式 paintStream 不调：
   流式期间每来一个 token 都会 innerHTML=html 重建一次，此时插 <video> 会被反复
   销毁重挂，正在播的片子直接被打断。流式那段交给 embedAgentMedia 兜。
   只处理 <a>：裸路径（`media/x.mp4` 写在反引号里）不会被 marked 变成链接，
   那是 embedAgentMedia 的活儿，别在这里硬猜。 */
function upgradeVideoLinks(root){
  if(!root||!root.querySelectorAll) return 0;
  let n=0;
  root.querySelectorAll('a').forEach(a=>{
    const href=(a.getAttribute('href')||'').trim();
    if(!_isVideoHref(href)) return;
    const v=document.createElement('video');
    v.controls=true; v.preload='metadata'; v.playsInline=true;
    v.src=_forceInline(href); v.className='msgvideo';
    a.replaceWith(v); n++;
  });
  return n;
}

/* 点击图片/视频放大查看 */
function zoomMedia(src){
  const safe=esc(src||'');
  if(_isVideoHref(safe)){
    openModal('视频', `<video src="${safe}" controls autoplay style="max-width:100%;max-height:70vh;border-radius:10px"></video>`);
  }else{
    openModal('图片', `<img src="${safe}" style="max-width:100%;max-height:70vh;border-radius:8px;object-fit:contain">`);
  }
}

/* ===== 过程输出：正文只留结论，过程进右侧运行面板 =====
   以前每条 terminal 命令/输出都是正文里的一行（命令 JSON + 多行输出），
   一屏就被明细塞满，读结论要往下翻很久——翻的时候它还在动。
   现在：
   - 普通过程行（工具回显、命令输出摘要）只进右侧面板「命令」区（最多留 5 条）；
   - ✗/⚠ 失败行**仍然进正文**、单独标红常显，同时面板里也留一份——
     事故不能被搬进侧栏，那是唯一必须一眼看到的东西。 */
export function addTool(t){
  /* 正文红字只留给 ✗（真事故：超时、命令不存在、没输出）。
     ⚠ 原本也判成 bad —— 但内核把「上下文已压缩」「创建快照」这类正常运行时的
     运维动作也走 notice 通道，外壳统一套 ⚠ 就等于把常规操作渲染成报错，
     用户满屏红字以为出事了。⚠ 现在只进右栏，正文不再刷。 */
  const bad=/^✗/.test(t);
  if(bad){
    const d=document.createElement('div');d.className='msg tool bad';
    d.innerHTML='<span class="tick">›</span><span></span>';
    d.querySelector('span:last-child').textContent=t;
    els.msgs.appendChild(d);scroll();
    // 面板里也记一笔：翻命令时能对上「这行是失败的那条」
    try{ dockAddLine(t); }catch{}
    return;
  }
  try{ dockAddLine(t); }catch{}
}

/* ===== 工具调用：渲染逻辑全部搬到 views/rundock.js =====
   正文里不再有工具卡片与日志折叠组——过程只进右侧运行面板。
   这里保留 addToolCall / addTool 两个出口，负责「失败回正文」这条唯一例外。 */

/* ===== 附件气泡：send_file → 聊天软件式文件卡片 =====
   为什么放正文而不是右侧运行面板：工具调用是过程，但**发出去的文件是交付物**。
   把交付物塞进折叠的命令列表里，用户还得展开一层才知道东西在哪、能不能点。
   所以 send_file 单独走一条渲染路径：正文里一张卡片，图标/文件名/大小/下载。
   样式随模块注入（不走 css 目录）：卡片必须和这份渲染逻辑同生共死，
   分开放容易被后来的全局样式盖掉，出现"有逻辑没外形"的半成品。 */
const _ATT_CSS = `
.msg.att{display:flex;flex-direction:column;align-items:flex-start;gap:4px;margin:8px 0 12px;}
.att-card{display:flex;align-items:center;gap:10px;width:340px;max-width:82%;
  padding:10px 12px;background:var(--bg-elev,#fff);border:1px solid var(--line,rgba(20,40,80,.12));
  border-radius:10px;box-shadow:0 1px 2px rgba(20,40,80,.06);transition:box-shadow .16s,border-color .16s,transform .16s;}
.att-card:hover{box-shadow:0 4px 14px rgba(20,40,80,.12);border-color:rgba(20,40,80,.2);transform:translateY(-1px);}
.att-ico{flex:0 0 38px;width:38px;height:38px;border-radius:8px;display:grid;place-items:center;
  color:#fff;font:600 10px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.6px;}
.att-ico.doc{background:#2f6fed;} .att-ico.code{background:#e07b39;}
.att-ico.img{background:#2aa06a;} .att-ico.pdf{background:#d8433b;}
.att-ico.zip{background:#7a5cd6;} .att-ico.data{background:#1f9c8f;}
.att-ico.media{background:#b4529e;}
.att-meta{min-width:0;flex:1;}
.att-name{font-size:13px;line-height:1.35;color:var(--txt,#1a2433);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.att-sub{font-size:11.5px;color:#86909c;margin-top:2px;}
.att-dl{flex:0 0 auto;padding:5px 12px;border-radius:6px;background:var(--brand,#2f6fed);color:#fff;
  font-size:12px;text-decoration:none;line-height:1.4;}
.att-dl:hover{filter:brightness(1.07);}
.att-cap{font-size:12px;color:#86909c;padding-left:2px;max-width:340px;}
`;
try {
  if (!document.getElementById('nx-att-css')) {
    const st = document.createElement('style');
    st.id = 'nx-att-css';
    st.textContent = _ATT_CSS;
    document.head.appendChild(st);
  }
} catch (e) {}

const _attNodes = new Map();

function _attArgs(tc) {
  let a = tc && tc.args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e) { a = null; } }
  return (a && typeof a === 'object' && !Array.isArray(a)) ? a : null;
}
function _attSize(n) {
  if (!(n >= 0)) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let s = Number(n), i = 0;
  while (s >= 1024 && i < u.length - 1) { s /= 1024; i++; }
  return (i === 0 ? String(Math.round(s)) : s.toFixed(1)) + ' ' + u[i];
}
const _ATT_KINDS = [
  [['.html', '.htm'], 'HTML', 'code'],
  [['.js', '.css', '.py', '.ts', '.json', '.sh', '.vue'], 'CODE', 'code'],
  [['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'], 'IMG', 'img'],
  [['.pdf'], 'PDF', 'pdf'],
  [['.zip', '.gz', '.tar', '.7z', '.rar'], 'ZIP', 'zip'],
  [['.csv', '.xls', '.xlsx'], 'XLS', 'data'],
  [['.doc', '.docx', '.md', '.txt'], 'DOC', 'doc'],
  [['.mp4', '.mov', '.mp3', '.wav'], 'MEDIA', 'media'],
];
function _attKind(name) {
  const n = String(name || '').toLowerCase();
  for (const [exts, label, cls] of _ATT_KINDS) if (exts.some((e) => n.endsWith(e))) return { label, cls };
  return { label: 'FILE', cls: 'doc' };
}

export function addAttachment(tc) {
  const a = _attArgs(tc);
  if (!a || !a.path) return false;
  const raw = String(a.path);
  const name = String(a.name || raw.split(/[\\/]/).pop() || '文件');
  const caption = String(a.caption || '');
  const inline = !!a.inline;
  // 视频必须走 inline：inline=0 时服务端回 Content-Disposition: attachment，
  // 浏览器拿到 <video> 的响应会直接拒绝播放（当成下载处理），
  // 表现就是「播放器是个黑框，点了没反应」或「又变成下载了」。
  const _isVid = /\.(mp4|webm|mov|ogv|m4v)$/i.test(name);
  // /api/* 要过令牌门禁，而 <a href> 带不了请求头 —— 只能走 ?token=（服务端 requestToken 认这个）
  const _tok = (typeof window !== 'undefined' && window.NOVA_TOKEN) ? window.NOVA_TOKEN : '';
  const href = '/api/files/download?path=' + encodeURIComponent(raw) + '&inline=' + ((inline || _isVid) ? 1 : 0)
    + (_tok ? '&token=' + encodeURIComponent(_tok) : '');

  let box = (tc.id && _attNodes.get(tc.id)) || null;
  if (box) return true; // 同一次调用会来 running/done 两遍，只画一张卡
  box = document.createElement('div');
  box.className = 'msg att';
  const k = _attKind(name);
  // 视频别画成「文件卡片，点一下才预览」——用户看到的就是「你把它当文件发我了」。
  // 直接给带控制条的播放器，文件名和大小跟在下面一行。
  if (_isVid) {
    box.innerHTML =
      '<video class="msgvideo" controls preload="metadata" playsinline '
        + 'style="max-width:100%;max-height:70vh;border-radius:10px"></video>'
      + '<div style="display:flex;gap:8px;align-items:center;margin-top:6px;font-size:12px;opacity:.8">'
        + '<span class="att-name" style="font-weight:600"></span>'
        + '<a class="att-dl" target="_blank" rel="noopener" '
          + 'style="opacity:.75;text-decoration:underline">打开原文件</a>'
        + '<span class="att-sub"></span>'
      + '</div>'
      + (caption ? '<div class="att-cap"></div>' : '');
    const vEl = box.querySelector('video');
    vEl.src = href;
    box.querySelector('.att-dl').href = href;
  } else {
    box.innerHTML =
      '<div class="att-card">' +
        '<div class="att-ico ' + k.cls + '">' + k.label + '</div>' +
        '<div class="att-meta"><div class="att-name"></div>' +
          '<div class="att-sub">' + (inline ? '点击预览' : '点击下载') + '</div></div>' +
        '<a class="att-dl" target="_blank" rel="noopener">' + (inline ? '预览' : '下载') + '</a>' +
      '</div>' +
      (caption ? '<div class="att-cap"></div>' : '');
    const link = box.querySelector('.att-dl');
    link.href = href;
    if (!inline) link.setAttribute('download', name);
  }
  const nameEl = box.querySelector('.att-name');
  nameEl.textContent = name;
  nameEl.title = raw;
  if (caption) box.querySelector('.att-cap').textContent = caption;
  els.msgs.appendChild(box);
  scroll();
  if (tc.id) _attNodes.set(tc.id, box);
  // 前端不知道文件多大：补拉一次元数据，别让卡片上永远缺斤数
  fetch('/api/files/info?path=' + encodeURIComponent(raw), {
    headers: _tok ? { 'x-nova-token': _tok } : {},
  })
    .then((r) => r.json())
    .then((info) => {
      if (!info || !info.ok) return;
      const sub = box.querySelector('.att-sub');
      if (sub) sub.textContent = _attSize(info.size) + (_isVid ? '' : (inline ? ' · 点击预览' : ' · 点击下载'));
    })
    .catch(() => {});
  return true;
}

export function addToolCall(tc){
  // send_file：交付物不是过程 → 正文画文件卡片，不进右侧运行面板
  if(tc && tc.tool === 'send_file'){
    let ok=false;
    try{ ok = addAttachment(tc); }catch(e){ ok=false; }
    if(ok) return;
  }
  // 工具调用（名字 / 参数 / 输出）是过程，只进右侧运行面板，不再铺进正文。
  // 唯一的例外仍然是失败：失败要在正文里看得见，所以额外补一条红字。
  if(!tc)return;
  // agent 说完话立刻去调工具 → 那句话是过程话术，不是结论，弱化一级
  const prev=els.msgs.lastElementChild;
  if(prev&&prev.classList&&prev.classList.contains('asst')&&!prev.classList.contains('interim')){
    prev.classList.add('interim');
  }
  const wasRunning = (tc.status==='running');
  try{ dockToolCall(tc); }catch{}
  // 正文里**不再逐条铺命令**：整轮的执行过程折成一行，默认收起。
  // 明细本来就在右侧「运行」面板（rundock 的 #rdCmds 卡片）里，正文再铺一遍是重复噪音：
  // 一次调用会先后收到 running/done 两个事件，于是同一条命令在正文里出现两遍。
  // 保留这一行折叠头，只为了解决「右栏收起时正文看不出还在干活」。
  if(!_replaying && !(tc.status==='error'||tc.isError)){
    toolFoldAdd(tc);
    scroll();
  }
  if(tc.status==='error'||tc.isError){
    /* 失败要分级，别一律标红。
       内核在非零退出码时按设计置 is_error=True（grep 没命中、ls 撞到不可读文件、
       测试红都是 0 以外的码，这是**确定性结果**不是工具故障），但外壳一律渲染成
       「✗ terminal 失败」——用户看到的是一片红，而实际上命令给了有用输出。
       分档：
         hard = 超时/命令不存在/没有输出 → 真出事，红字进正文，这是唯一必须一眼看到的
         soft = 有退出码且有输出       → 中性「退出码 N · 有输出」，只进右栏，不刷正文 */
    const raw=String(tc.output||'');
    const flat=raw.replace(/\s+/g,' ').trim();
    const codeMatch=flat.match(/Exit code (-?\d+)/);
    const body=flat.replace(/^\[Shell:[^\]]*\]\s*/,'').replace(/^Exit code -?\d+:\s*/,'').trim();
    const hard=!codeMatch || !body || /timed out|not found|No such file|command not found/i.test(flat);
    // 用户自己按了停止：工具被打断不是故障，正文里甩一条红字只会把一句话劈成两半
    const stoppedByUser=/已停止|用户中断|stopped by user|aborted|interrupt/i.test(flat);
    if(hard && !stoppedByUser){
      const d=document.createElement('div');
      d.className='msg tool bad';
      d.innerHTML='<span class="tick">›</span><span></span>';
      d.querySelector('span:last-child').textContent='✗ '+(tc.tool||'工具')+' 失败：'
        +flat.slice(0,200);
      els.msgs.appendChild(d);scroll();
    }else{
      // 软失败：右栏留一行中性记录，正文不动
      try{ dockAddLine('· '+(tc.tool||'工具')+' 退出码 '+codeMatch[1]+' · 有输出'); }catch{}
    }
  } else if(wasRunning){
    // 跑起来的时候把正文贴到底：用户眼睛在正文上，别让他以为卡住了
    scroll();
  }
}

/* ===== 正文里的工具过程：整轮折成一行，默认收起 =====
   以前每次工具调用在正文追加一行「工具名 + 参数片段」，还因为 running/done
   两个事件各来一次而在正文里出现两遍。现在只留一个折叠头：
   ▸ 执行过程 · N 步（点开看明细）——点开才看到命令，收起时只占一行。 */
let _toolFold = null;   // { box, head, body, rows:[{key,name,arg}], open }  当前这一轮的折叠组
                        // 注意：rows 是纯数据，**收起状态下 body 里不留任何 DOM**
                        // ——命令明细只在用户点开时才渲染出来，从物理上杜绝「折叠了还在显示」。

function toolFoldGroup(){
  if(_toolFold && _toolFold.box.isConnected) return _toolFold;
  const box = document.createElement('div');
  box.className = 'msg toolfold';
  box.innerHTML = '<div class="tf-h"><span class="tf-tg">›</span><span class="tf-dot"></span>'
    + '<span class="tf-txt"></span></div><div class="tf-b" hidden></div>';
  const head = box.querySelector('.tf-h');
  const body = box.querySelector('.tf-b');
  const g = { box, head, body, rows: [], open: false };
  head.onclick = () => {
    // 正文里**永远不铺命令**：点一下就把右侧运行面板打开，明细在那边看。
    // 以前这里是「就地展开」，结果折叠态一旦失效，整屏命令就糊在正文里。
    try{ setDockOpen(true); }catch{}
  };
  els.msgs.appendChild(box);
  _toolFold = g;
  return g;
}

function toolFoldAdd(tc){
  const g = toolFoldGroup();
  const key = tc.id != null ? String(tc.id) : ('k' + (g.rows.length + 1) + '-' + Date.now());
  let r = g.rows.find(x => x.key === key);
  if(!r){ r = { key, name: '', arg: '' }; g.rows.push(r); }
  r.name = tc.tool || '工具';
  r.arg  = String(tc.args || tc.input || '').replace(/\s+/g, ' ').slice(0, 140);
  const running = (tc.status === 'running');
  g.box.classList.toggle('done', !running);
  g.head.querySelector('.tf-txt').textContent =
    (running ? '正在执行' : '已执行') + ' · ' + g.rows.length + ' 步（点开看右栏明细）';
  return g;
}

/* 一轮结束：收口文案；用户没手动展开才收起，展开了就别抢他的视线 */
function closeToolFold(){
  const g = _toolFold;
  if(g && g.box.isConnected && g.rows.length){
    g.box.classList.add('done');
    if(!g.open){
      g.body.textContent = '';          // 收起态：DOM 里一条命令都不留
      g.body.hidden = true;
      g.head.querySelector('.tf-txt').textContent =
        '执行过程 · ' + g.rows.length + ' 步（已收起，点开看明细）';
    }else{
      g.head.querySelector('.tf-txt').textContent =
        '执行过程 · ' + g.rows.length + ' 步';
    }
  }
  _toolFold = null;
}

let _replaying = false;        // 历史回放中：不生成进度行（否则翻旧会话满屏都是它）
export function setReplaying(v){ _replaying = !!v; }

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

/* ===== update_plan：计划只进右侧运行面板 =====
   以前是一张卡片插在正文里，跑几步就被后面的输出顶上去，想看一眼「做到哪了」
   得往上翻好几屏。现在固定在右侧面板顶部：哪步在跑、完成几项，一直看得见。 */
export function showPlan(steps,convId){
  try{ dockShowPlan(steps,convId); }catch{}
}
export function resetPlanCard(){ try{ dockResetPlan(null); }catch{} }

/* ===== 流式增量渲染 =====
   问题根源：流式阶段 ws.js 只做 `at.textContent = 累积原文`，而 .msg 是
   white-space:pre-wrap —— 于是屏幕上铺的是 **markdown 源码**：`**粗体**`、
   `| a | b |` 表格竖线、``` 围栏、`### 标题` 全按字面显示；直到 assistant_flush
   才 renderMarkdown 解析一次，视觉上就是"边输出边乱，输出完才变好看"。

   现在按 ~110ms 节流做增量渲染，且只在「安全边界」之前 parse：
   未闭合的代码围栏之后一律作为纯文本尾巴显示，避免半截表格/代码块反复重排抖动。
   真源码单独存 WeakMap —— 渲染后 el.textContent 已是纯文本，再拿去 parse 会丢语法。 */
const SRC = new WeakMap();      // el -> markdown 源码
const TIMERS = new WeakMap();   // el -> 节流定时器

// 排查探针：控制台敲 window.__novaStreamMD 就知道当前页面跑的是不是增量渲染版本。
// 之前"改完还是老样子"最常见的原因是页面没真正重载（模块图被浏览器内存缓存住）。
if (typeof window !== 'undefined') {
  window.__novaStreamMD = 'v1-110ms';
  try { console.info('[nova] 流式 markdown 增量渲染已启用:', window.__novaStreamMD); } catch {}
}

export function appendStreamSource(el, extra){
  if (!el || !extra) return;
  const cur = SRC.get(el);
  if (typeof cur === 'string') SRC.set(el, cur + extra);
}

// 可安全交给 marked 的前缀长度：最后一个「围栏外空行」；围栏未闭合则不再往后切
function stableCut(src){
  let off = 0, fence = null, cut = 0;
  for (const line of String(src).split('\n')) {
    const t = line.trim();
    const m = t.match(/^(```+|~~~+)/);
    if (m) { if (!fence) fence = m[1][0]; else if (m[1][0] === fence) fence = null; }
    else if (!fence && t === '') cut = off + line.length + 1;
    off += line.length + 1;
  }
  return fence ? cut : String(src).length;
}

function paintStream(el){
  LIVE_STREAM = true;
  const buf = SRC.get(el) || '';
  if (!el.isConnected) return;
  ensureMarkdownRenderer();
  if (!window.marked) { el.textContent = buf; el.style.whiteSpace = 'pre-wrap'; return; }
  const cut = stableCut(buf);
  let html = '';
  try { html = window.marked.parse(buf.slice(0, cut), { breaks: true, gfm: true }); }
  catch { el.textContent = buf; el.style.whiteSpace = 'pre-wrap'; return; }
  el.innerHTML = html;
  el.style.whiteSpace = 'normal';
  const done = enhanceMdDom(el) || 0;
  const tail = buf.slice(cut);
  if (!tail) return;
  // 未闭合的 svg 围栏：源码还在传，但给人看的应该是「图正在长出来」，
  // 而不是一堆标签或者一句占位。直接把半张图挂进 DOM，边走边画。
  const fence = /(^|\n)[ \t]*(```+|~~~+)[ \t]*([\w+#.-]*)/.exec(tail);
  const lang = fence ? String(fence[3] || '').toLowerCase() : '';
  if (fence && (lang === 'svg' || lang === 'svgxml')) {
    const head = tail.slice(0, fence.index).trim();
    if (head) {
      const t = document.createElement('span');
      t.className = 'md-tail';
      t.textContent = head + '\n';
      el.appendChild(t);
    }
    const body = tail.slice(fence.index + fence[0].length);
    let map = _livePainters.get(el);
    if (!map) { map = new Map(); _livePainters.set(el, map); }
    let p = map.get(done);
    if (!p) { p = new LiveSvgPaint(); map.set(done, p); }
    try {
      p.attach(el);
      p.feed(body);
      _liveRoots.add(el);
    } catch (err) {
      console.warn('[live-svg] 半张图挂载失败', err);
      const t = document.createElement('span');
      t.className = 'md-tail';
      t.style.cssText = 'color:#94a3b8;font-style:italic;font-size:12px;white-space:pre-wrap';
      t.textContent = '正在绘制图表…';
      el.appendChild(t);
    }
    return;
  }
  const s = document.createElement('span');
  s.className = 'md-tail';
  s.textContent = tail;
  el.appendChild(s);
}

/* ===== 正文消毒：剥掉「工具名 + JSON 参数」这种回显 =====
   有的通路会把工具调用原文（terminal{"command":"cd …"}）当正文吐出来。
   那是给机器看的，不是给人读的：命令只该出现在右侧运行面板。
   行首匹配已知工具名 + 紧跟 `{`，所以正常人写文章不会被误伤。 */
const TOOL_ECHO_RE = /^\s*(?:terminal|shell|bash|read_file|write_file|patch_file|search_files|list_directory|web_search|web_fetch|extract_urls|ssh_exec|screenshot|ui_action|view_image|update_plan|ask_user|load_tools|load_skill|git|process|checkpoint|rollback|remember|chat_search|task_report|delegate_task|delegate_batch|generate_image|mcp_[\w.-]+)\s*\{/;

export function stripToolEcho(s){
  const str = s == null ? '' : String(s);
  if(str.indexOf('{') < 0) return str;
  const lines = str.split('\n');
  const kept = lines.filter(l => !TOOL_ECHO_RE.test(l));
  return kept.length === lines.length ? str : kept.join('\n');
}

export function streamRender(el, buf){
  if (!el) return;
  const clean = stripToolEcho(buf);
  SRC.set(el, clean);
  if (TIMERS.has(el)) return; // 节流：同一气泡 110ms 内只重绘一次
  TIMERS.set(el, setTimeout(() => { TIMERS.delete(el); try { paintStream(el); } catch (e) {} }, 110));
}

/* ===== 内联图表：```svg 围栏直接画成图 =====
   marked 的 html renderer 被我们改成了「一律转义」，所以模型吐任何原始 HTML
   都只会显示成源码——这是安全上必须保留的。但"在对话里画图"确实需要一条
   受控通道，于是只认 ```svg 这一个围栏：解析出来的节点逐个过白名单，
   script / foreignObject / iframe / on* 事件 / javascript: 链接全部剔除，
   剩下的才 importNode 进气泡。 */
const SVG_BAD_TAGS = new Set(['script','foreignobject','iframe','object','embed','audio','video','animate','set']);

function sanitizeSvg(src){
  const txt = String(src || '').trim();
  if (!/^<svg[\s>]/i.test(txt)) return null;
  let doc;
  try { doc = new DOMParser().parseFromString(txt, 'text/html'); } catch { return null; }
  const svg = doc.body && doc.body.querySelector('svg');
  if (!svg) return null;
  svg.querySelectorAll('*').forEach(n => {
    if (SVG_BAD_TAGS.has(n.tagName.toLowerCase())) { n.remove(); return; }
    for (const a of Array.from(n.attributes)) {
      const k = a.name.toLowerCase();
      if (k.startsWith('on')) n.removeAttribute(a.name);
      else if ((k === 'href' || k === 'xlink:href') && /^\s*(javascript|data:text\/html)/i.test(a.value)) n.removeAttribute(a.name);
      else if (k === 'style' && /javascript:|expression\s*\(/i.test(a.value)) n.removeAttribute(a.name);
    }
  });
  // <style> 不能整块丢掉（那样模型画的配色全没了），但也不能原样插进页面——
  // SVG 里的选择器内联后是**全局**的，一条 text{fill:red} 会把整个界面染红。
  // 于是给根节点发一个一次性 class，把每条规则都前缀化成只有本图后代命中。
  const badge = 'nxsvg-' + Math.random().toString(36).slice(2, 8);
  svg.setAttribute('class', ((svg.getAttribute('class') || '') + ' ' + badge).trim());
  svg.querySelectorAll('style').forEach(st => {
    const scoped = String(st.textContent || '').split('}').map(rule => {
      const i = rule.indexOf('{');
      if (i < 0) return '';
      const head = rule.slice(0, i).trim();
      const body = rule.slice(i + 1);
      if (!head || head.startsWith('@')) return '';
      const sel = head.split(',').map(s => s.trim()).filter(Boolean)
        .map(s => (/^svg$/i.test(s) ? 'svg.' + badge : 'svg.' + badge + ' ' + s)).join(', ');
      return sel + '{' + body + '}';
    }).join('\n');
    st.textContent = scoped;
  });

  const node = document.importNode(svg, true);
  // 固定像素宽高会让小图被裁、大图撑破版面；改成按 viewBox 宽自适应上限，
  // 小图标不会被拉到满屏，泳道图这类宽图仍然吃满气泡宽度。
  node.removeAttribute('width');
  node.removeAttribute('height');
  const vb = String(node.getAttribute('viewBox') || '').trim().split(/[\s,]+/);
  const vbW = parseFloat(vb[2] || '0');
  if (vbW > 0) node.style.maxWidth = Math.round(Math.max(320, Math.min(vbW, 900))) + 'px';
  if (!node.getAttribute('preserveAspectRatio')) node.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  const box = document.createElement('div');
  box.className = 'mdsvg';
  box.appendChild(node);
  return box;
}

/* ===== 手绘入场：让图「一笔一笔」长出来 =====
   SVG 本身是声明式的，没有"笔画"概念——浏览器一次性把整个 DOM 树光栅化。
   要做出逐笔观感，就是把每条描边先藏起来（stroke-dashoffset = 全长，
   等于"一笔都没画"），再按顺序补到 0（"这一笔画完了"）。
   填充与文字排在所有描边之后淡入，否则色块会先于轮廓跳出来。
   同一张图只入场一次：流式重绘会反复重建 DOM，不拦住就会一直抖。 */
let _drawTimer = null;
let LIVE_STREAM = false;   // 流式传输进行中：此间绝不建真图
function drawInSvg(node){
  if (!node || typeof node.animate !== 'function') return;
  try {
    // ?drawtest=1 强制播放，用来区分「系统开了减少动效」和「代码根本没跑」
    const force = /(?:^|[?&])drawtest=1/.test(location.search);
    if (!force && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const strokes = [], fades = [];
    node.querySelectorAll('path,line,polyline,polygon,rect,circle,ellipse').forEach(el => {
      const stroke = String(el.getAttribute('stroke') || '').toLowerCase();
      const sw = parseFloat(el.getAttribute('stroke-width') || '1');
      const fillAttr = el.getAttribute('fill');
      const hasStroke = !!stroke && stroke !== 'none' && !(sw === 0);
      const hasFill = fillAttr !== null && String(fillAttr).toLowerCase() !== 'none';
      // 本来就画着虚线的元素，改 stroke-dasharray 会毁掉它的样式，退化成淡入
      const dashed = el.hasAttribute('stroke-dasharray');
      if (hasStroke && !dashed) strokes.push(el);
      if (hasFill) fades.push(el);
    });
    node.querySelectorAll('text,tspan').forEach(t => fades.push(t));

    const step = Math.min(85, Math.max(20, 1400 / Math.max(strokes.length, 1)));
    console.info('[draw-in]', 'strokes=' + strokes.length, 'fades=' + fades.length, 'step=' + Math.round(step));
    strokes.forEach((el, i) => {
      let len = 0;
      try { len = el.getTotalLength(); } catch (e) { len = 0; }
      if (!len || !isFinite(len)) {
        el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: i * step, fill: 'both', easing: 'ease-out' });
        return;
      }
      // 关键：dash 的初始态也写进 keyframe，绝不碰 el.style——
      // 万一动画没跑起来（浏览器不支持 / 被 GC），元素仍是原样可见，不会凭空消失。
      const dash = len + ' ' + len;
      el.animate(
        [{ strokeDasharray: dash, strokeDashoffset: len }, { strokeDasharray: dash, strokeDashoffset: 0 }],
        { duration: Math.max(320, Math.min(800, len * 2.6)), delay: 80 + i * step, fill: 'both', easing: 'ease-in-out' }
      );
    });
    const fillDelay = 80 + Math.round(strokes.length * step * 0.55) + 60;
    fades.forEach((el, i) => {
      el.animate([{ opacity: 0 }, { opacity: 1 }],
        { duration: 240, delay: fillDelay + i * 14, fill: 'both', easing: 'ease-out' });
    });
  } catch (e) { /* 动不起来就让图静静显示，不能把渲染搞挂 */ }
}

/* 流式渲染每来一个 token 都会重建这块 DOM。动画若立刻开跑，就会跑在马上被丢弃的
   旧节点上，用户看到的最终节点则是全新、没有任何动画的 —— 结果就是"完全没动"。
   所以统一 debounce 到 DOM 稳定后，再对当前仍在文档里的图播放。 */
/* ===== 活的图（live widget）=====
   图不止能看，还能点。但执行 script 的口子不能开——sanitizeSvg 那把刀是安全
   底线，破一次就全破。于是改成「数据属性 + 事件代理」：图里只声明意图
   （data-nx-*），行为全部由宿主实现，模型在 SVG 里写什么都不可能调到代码。
     data-nx-tip="说明"      悬停出浮层（触屏点按同样触发）
     data-nx-ask="一句话"    点一下把这句话填进输入框，光标落到末尾
     data-nx-toggle="组名"   点一下显隐所有 data-nx-group="组名" 的元素
   ask 只填空、不代发：图由模型生成，若允许它直接触发发送，等于把「代你说话」
   的权限交给一份可被内容影响的数据。填好、聚焦，按不按回车仍归人。 */
const _liveBound = new WeakSet();
let _liveTipEl = null;
function showLiveTip(text, x, y){
  if (!_liveTipEl){
    _liveTipEl = document.createElement('div');
    _liveTipEl.className = 'nxlive-tip';
    document.body.appendChild(_liveTipEl);
  }
  _liveTipEl.textContent = text;
  _liveTipEl.style.display = 'block';
  const r = _liveTipEl.getBoundingClientRect();
  let px = x + 14, py = y + 16;
  if (px + r.width > window.innerWidth - 8) px = window.innerWidth - r.width - 8;
  if (py + r.height > window.innerHeight - 8) py = y - r.height - 12;
  _liveTipEl.style.left = Math.max(8, px) + 'px';
  _liveTipEl.style.top = Math.max(8, py) + 'px';
}
function hideLiveTip(){ if (_liveTipEl) _liveTipEl.style.display = 'none'; }

function bindLiveSvg(box){
  const svg = box && box.querySelector('svg');
  if (!svg || _liveBound.has(svg)) return;
  if (!svg.querySelector('[data-nx-tip],[data-nx-ask],[data-nx-toggle]')) return;
  _liveBound.add(svg);
  svg.classList.add('nxlive');
  const hit = (e, attr) => {
    const el = e.target && e.target.closest ? e.target.closest('[' + attr + ']') : null;
    return el && svg.contains(el) ? el : null;
  };
  svg.addEventListener('pointerover', e => {
    const el = hit(e, 'data-nx-tip');
    if (el) showLiveTip(String(el.getAttribute('data-nx-tip') || '').slice(0, 300), e.clientX, e.clientY);
    else hideLiveTip();
  });
  svg.addEventListener('pointerleave', hideLiveTip);
  svg.addEventListener('click', e => {
    const ask = hit(e, 'data-nx-ask');
    if (ask){
      const q = document.getElementById('q');
      const text = String(ask.getAttribute('data-nx-ask') || '').slice(0, 500);
      if (q && text){
        q.value = text;
        q.dispatchEvent(new Event('input', { bubbles: true }));
        q.focus();
        try { q.setSelectionRange(text.length, text.length); } catch {}
      }
      hideLiveTip();
      return;
    }
    const tg = hit(e, 'data-nx-toggle');
    if (tg){
      const name = String(tg.getAttribute('data-nx-toggle') || '');
      if (!name) return;
      let group = [];
      try { group = Array.from(svg.querySelectorAll('[data-nx-group="' + CSS.escape(name) + '"]')); } catch { group = []; }
      if (!group.length) return;
      // 以组当前真实状态为准，而不是猜「点一下应该反着来」
      const nowHidden = group.some(n => n.classList.contains('nx-hidden'));
      const show = nowHidden;
      group.forEach(n => n.classList.toggle('nx-hidden', !show));
      tg.classList.toggle('nx-on', show);
      hideLiveTip();
    }
  });
}

function mountSvgBox(box){
  const svg = box && box.firstElementChild;
  if (svg && svg.tagName.toLowerCase() === 'svg') svg.classList.add('nova-draw-pending');
  bindLiveSvg(box);
  scheduleDrawIn();
}
function flushPendingDraw(){
  const list = Array.from(document.querySelectorAll('svg.nova-draw-pending'));
  // 一批冒出超过 3 张 = 历史会话回放。几十张图同时生长不是"手绘"，是故障现场。
  // 只给真正新画的图播动画，回放一律静态呈现。
  const bulk = list.length > 3;
  list.forEach(svg => {
    svg.classList.remove('nova-draw-pending');
    if (svg.isConnected && !bulk) drawInSvg(svg);
  });
}
function scheduleDrawIn(){
  clearTimeout(_drawTimer);
  _drawTimer = setTimeout(flushPendingDraw, 40);
}

/* ===== 输出即绘制（live paint）=====
   流式期间每来一个 token，气泡 DOM 都会被重建一次。过去的做法是挂一句
   「正在绘制图表…」，等收尾再整图播一遍入场动画——那不是画图，是画完之后
   补拍的动画，用户看得出来。

   这里改成边到边建：
     1) 容错解析：把半张图补齐闭合标签，先挂上 DOM；
     2) 已挂的节点**永不重建**，只增量 append，动画因此不会被重置；
     3) 正在传输的那一条实时改 d，笔尖用 getPointAtLength 跟着末端走；
     4) 描边时长按线长算，长笔慢、短笔快。
   上限：token 流不等于笔迹流，一条 500 字符的 d 没传完，后半截谁都画不出来。
   所以提示词那边要约束「按绘制顺序、每行一个图元」，让 token 自己按笔序落。 */
const SVGNS = 'http://www.w3.org/2000/svg';
const PAINT_SEL = 'path,line,polyline,polygon,rect,circle,ellipse,text';
const PAINT_ATTRS = ['fill','stroke','stroke-width','stroke-linecap','stroke-linejoin',
  'rx','ry','x','y','width','height','font-size','font-weight','text-anchor',
  'dominant-baseline','d','r','cx','cy','points','x1','y1','x2','y2','opacity','transform'];
const _livePainters = new WeakMap();   // root -> Map(svg 序号 -> LiveSvgPaint)
const _liveRoots = new WeakSet();      // 流式期间真的边画边建过的气泡
function reducedMotion(){
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/* 把半截 SVG 补成合法文档，只补标签闭合，不补属性——
   属性还没到的图元，本来就该看起来"没画完"。 */
function closeSvgTags(s){
  const stack = [];
  const re = /<(\/?)([a-zA-Z][\w:-]*)([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(s))) {
    const slash = m[1], tag = m[2].toLowerCase(), self = m[4];
    if (self || tag === 'svg') continue;
    if (slash) { const i = stack.lastIndexOf(tag); if (i >= 0) stack.length = i; }
    else stack.push(tag);
  }
  let out = s;
  for (let i = stack.length - 1; i >= 0; i--) out += '</' + stack[i] + '>';
  return /<\/svg>\s*$/i.test(out) ? out : out + '</svg>';
}

/* 未完成的 d：丢掉最后一个数值不够的指令段，只画能连起来的部分。
   这是"画到哪算哪"的关键——不等属性齐，先拿现有骨架走。 */
function partialD(d){
  const seg = String(d || '').match(/[MLCQTAHVmlcqhztaz][^MLCQTAHVZmlcqhztaz]*/g);
  if (!seg || !seg.length) return d;
  const last = seg[seg.length - 1].trim();
  if (!last) return d;
  const cmd = last[0];
  const nums = last.slice(1).trim().split(/[\s,]+/).filter(Boolean);
  const need = /^[MLTml]$/.test(cmd) ? 2 : /^[QqSs]$/.test(cmd) ? 4 : /^[Cc]$/.test(cmd) ? 6 : 0;
  if (!need) return seg.join('');
  if (nums.length < need) seg.pop();
  else seg[seg.length - 1] = cmd + nums.slice(0, Math.floor(nums.length / need) * need).join(' ');
  return seg.join('');
}

class LiveSvgPaint {
  constructor(){
    this.box = document.createElement('div');
    this.box.className = 'mdsvg mdsvg-live';
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.style.width = '100%';
    this.g = document.createElementNS(SVGNS, 'g');
    this.g.appendChild(document.createTextNode(''));
    this.tip = document.createElementNS(SVGNS, 'circle');
    this.tip.setAttribute('r', '3');
    this.tip.setAttribute('fill', '#5eead4');
    this.tip.setAttribute('opacity', '0');
    svg.appendChild(this.g);
    svg.appendChild(this.tip);
    this.box.appendChild(svg);
    this.svg = svg;
    this.mounted = [];      // 已 append 的真实节点，永不重建
    this.raf = null;
    this.pending = '';
  }

  _stroke(el){
    if (reducedMotion()) return;
    const tag = el.tagName.toLowerCase();
    if (tag === 'text') {
      el.style.opacity = '0';
      el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, fill: 'both', easing: 'ease-out' });
      return;
    }
    const stroke = String(el.getAttribute('stroke') || '').toLowerCase();
    if (!stroke || stroke === 'none' || el.hasAttribute('stroke-dasharray')) return;
    let len = 0;
    try { len = el.getTotalLength ? el.getTotalLength() : 0; } catch { len = 0; }
    if (!len || !isFinite(len)) return;
    const dash = len + ' ' + len;
    el.animate(
      [{ strokeDasharray: dash, strokeDashoffset: len }, { strokeDasharray: dash, strokeDashoffset: 0 }],
      { duration: Math.max(200, Math.min(760, len * 2.8)), fill: 'both', easing: 'cubic-bezier(.4,.1,.25,1)' }
    );
  }

  /* 已挂载节点只同步增量，绝不重建；isLive 的那条用半截 d 顶着画 */
  _sync(el, src, isLive){
    const tag = el.tagName.toLowerCase();
    if (tag === 'path') {
      const raw = src.getAttribute('d') || '';
      const d = isLive ? partialD(raw) : raw;
      if (d && el.getAttribute('d') !== d) {
        el.setAttribute('d', d);
        if (isLive) this._moveTip(el);
      }
    } else if (tag === 'text') {
      const t = src.textContent || '';
      if (el.textContent !== t) el.textContent = t;
    }
    // rect/circle 的属性极短，一次就到齐，直接保持同步即可
  }

  _moveTip(el){
    try {
      const p = el.getPointAtLength(el.getTotalLength());
      this.tip.setAttribute('cx', p.x);
      this.tip.setAttribute('cy', p.y);
      this.tip.setAttribute('opacity', '1');
      // 把真图笔尖的屏幕坐标广播出去：助手的画笔直接钉在这里逐笔跟着画，
      // 而不是在她自己那块假画板上比划。坐标由真图 SVG 的 CTM 换算，天然对齐滚动/缩放。
      try {
        const m = this.tip.getScreenCTM();
        if (m) {
          const s = new DOMPoint(p.x, p.y).matrixTransform(m);
          window.dispatchEvent(new CustomEvent('nova-assistant-draw-tip', {
            detail: { x: s.x, y: s.y, box: this.box }
          }));
        }
      } catch {}
    } catch { this.tip.setAttribute('opacity', '0'); }
  }

  /* 气泡每次 innerHTML 重写，box 会被摘下来；这里负责重新挂回去 */
  attach(parent){
    this.host = parent;
    if (this.mounted.length && this.box.parentElement !== parent) parent.appendChild(this.box);
  }

  feed(text){
    this.pending = text;
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = null; this._paint(this.pending); });
  }

  _paint(text){
    const src = String(text || '').trim();
    if (!/^```?svg|<svg[\s>]/i.test(src) && !/<svg[\s>]/i.test(src)) return;
    const at = src.indexOf('<svg');
    if (at < 0) return;
    // 复用既有白名单：script/foreignObject/on* 等照样被剔除，边画边建不降低安全性
    const clean = sanitizeSvg(closeSvgTags(src.slice(at)));
    const srcSvg = clean && clean.firstElementChild;
    if (!srcSvg) return;

    const vb = srcSvg.getAttribute('viewBox');
    if (vb && this.svg.getAttribute('viewBox') !== vb) {
      this.svg.setAttribute('viewBox', vb);
      const w = parseFloat(String(vb).trim().split(/[\s,]+/)[2] || '0');
      if (w > 0) this.box.style.maxWidth = Math.round(Math.max(320, Math.min(w, 900))) + 'px';
    }

    const targets = Array.from(srcSvg.querySelectorAll(PAINT_SEL));
    if (!targets.length) return;
    const liveIdx = targets.length - 1;   // 最后一条 = 正在传输

    for (let i = 0; i < targets.length; i++) {
      const el = targets[i];
      if (i < this.mounted.length) {
        this._sync(this.mounted[i], el, i === liveIdx);
        continue;
      }
      const node = document.importNode(el, true);
      for (const a of Array.from(node.attributes)) {
        if (!PAINT_ATTRS.includes(a.name.toLowerCase())) node.removeAttribute(a.name);
      }
      this.g.appendChild(node);
      this.mounted.push(node);
      this._stroke(node);
    }

    if (!reducedMotion()) this._moveTip(this.mounted[liveIdx]);
    // 第一笔落下时图才出现，空 box 不占版面
    const first = this.box.parentElement !== this.host;
    if (this.host && first) this.host.appendChild(this.box);
    // 图真正开始画了，通知桌面助手小人跑进这条消息里陪着画
    if (first) emitDrawStart(this.host);
  }
}

/* ===== 助手动画跑进对话框作画 =====
   回复仍由 Nova 主模型走正常对话流；图由 LiveSvgPaint 逐笔绘出。
   这里只在「图开始落笔 / 本轮绘制结束」时广播事件，桌面助手据此把小人送进
   这条消息里陪着画、画完再撤——对话内容归 Nova，动画归助手，互不串台。 */
function emitDrawStart(hostBox){
  try{
    const msg = hostBox && hostBox.closest ? hostBox.closest('.msg.asst') : null;
    window.dispatchEvent(new CustomEvent('nova-assistant-draw-start',{detail:{msg,box:hostBox}}));
  }catch{}
}
function emitDrawEnd(){
  try{ window.dispatchEvent(new CustomEvent('nova-assistant-draw-end')); }catch{}
}

function enhanceMdDom(root, alreadyPainted){
  if (!root || !root.querySelectorAll) return 0;
  let svgIdx = -1;
  root.querySelectorAll('pre > code').forEach(code => {
    if (!/\blanguage-(svg|svgxml)\b/.test(code.className || '')) return;
    svgIdx++;
    const src = code.textContent || '';
    const pre = code.parentElement;
    if (!pre || !pre.parentElement) return;
    if (LIVE_STREAM) {
      // 边到边建：同一个围栏复用同一个 painter，已画的节点一个都不重建
      let map = _livePainters.get(root);
      if (!map) { map = new Map(); _livePainters.set(root, map); }
      let painter = map.get(svgIdx);
      if (!painter) { painter = new LiveSvgPaint(); map.set(svgIdx, painter); }
      try {
        painter.feed(src);
        if (painter.mounted.length && !painter.box.isConnected) pre.replaceWith(painter.box);
        _liveRoots.add(root);
        return;
      } catch (err) {
        console.warn('[live-svg] 边画边建失败，退回占位', err);
      }
      // 兜底仍然保留：画不动就挂占位，绝不把渲染搞挂
      // 流式传输中绝不建真图：每来一个 token 都会重建 DOM，图就变成
      // 「代码闪一下 → 整张图蹦出来 → 被打断重画」的死循环，怎么调时序都不对。
      // 先挂一句占位，等收尾渲染一次性出图 + 立刻开画。
      const ph = document.createElement('div');
      ph.className = 'mdsvg-wait';
      ph.style.cssText = 'color:#94a3b8;font-style:italic;font-size:12px;padding:6px 0';
      ph.textContent = '正在绘制图表…';
      pre.replaceWith(ph);
      // 兜底：万一这轮没走到收尾渲染（中断、异常），2.5s 后自己把图挂上
      setTimeout(() => {
        if (!ph.isConnected) return;
        const late = sanitizeSvg(src);
        if (!late) return;
        ph.replaceWith(late);
        mountSvgBox(late);
      }, 2500);
      return;
    }
    const box = sanitizeSvg(src);
    if (box) {
      pre.replaceWith(box);
      // 流式期间已经边画边建过：收尾直接定格，绝不重播一遍入场动画
      if (alreadyPainted || _liveRoots.has(root)) {
        const s = box.firstElementChild;
        if (s) s.classList.remove('nova-draw-pending');
      } else mountSvgBox(box);
    }
  });
  return svgIdx + 1;
}

/* ===== Markdown 渲染（整段解析：流结束 / 历史回放） ===== */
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

export function renderMarkdown(el, srcOpt){
  if(!el) return;
  LIVE_STREAM = false;
  ensureMarkdownRenderer();
  if(!window.marked) return;
  // 已经做过增量渲染时，textContent 是「渲染后的纯文本」，再 parse 会丢掉全部语法，
  // 所以优先用 WeakMap 里的源码
  const raw = stripToolEcho((typeof srcOpt === 'string') ? srcOpt : (SRC.get(el) || el.textContent || ""));
  const pending = TIMERS.get(el);
  if(pending){ clearTimeout(pending); TIMERS.delete(el); } // 收尾渲染后别再被节流定时器覆盖
  // 分离末尾的 "─ 完成 (...) ─" 标记（endRun 之后追加的）
  const m = raw.match(/(\n─ 完成 \([^)]*\) ─\s*)$/);
  const body = m ? raw.slice(0, m.index) : raw;
  const tail = m ? raw.slice(m.index + 1) : "";
  let html = "";
  try{ html = window.marked.parse(body, { breaks: true, gfm: true }); }
  catch(e){ console.error("marked parse failed", e); return; }
  // 直接落在 el 上，不套 wrap：流式 paintStream 也是 el.innerHTML=html，
  // 两条路径必须产出同一层结构（.at > p/h1/table）。多一层 div 会让
  // `.at > :first-child / :last-child` 的间距规则命中不同元素，表现就是
  // 「输出时紧凑、刷新后多出一截空白」。marked 的 renderer.html 已转义原始
  // HTML，不需要再用 wrap 做第二遍消毒。
  const alreadyPainted = _liveRoots.has(el);   // 流式期间边画边建过 → 收尾不重播动画
  el.innerHTML = html;
  enhanceMdDom(el, alreadyPainted);   // ```svg 围栏 → 真图（必须在 hljs 之前，替换掉就不再是 code）
  // 视频链接 → 原生播放器（mp4/webm/ogg/mov，含签名预览链 ?p=xxx.mp4&sig=..）
  upgradeVideoLinks(el);
  // 图片点击放大
  el.querySelectorAll("img").forEach(im => {
    const src = im.getAttribute("src") || "";
    if (src) { im.style.cursor = "zoom-in"; im.onclick = (ev)=>{ ev.stopPropagation(); zoomMedia(src); }; }
  });
  // 代码高亮
  if(window.hljs){
    el.querySelectorAll("pre code").forEach(c => {
      try{ window.hljs.highlightElement(c); }catch{}
    });
  }
  // 必须是 normal：.msg 的 white-space:pre-wrap 是给流式纯文本用的，
  // 渲染成 HTML 后它会把标签之间的换行当成真空行（卡片被撑高的老问题同源）
  el.style.whiteSpace = "normal";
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
  // 这一轮的执行过程收口成一行并保持收起（明细在右侧运行面板）
  try{ closeToolFold(); }catch{}
  // 一轮结束：过程已经只在右侧面板里，正文不需要收尾折叠动作
  if(state.cur){const c=state.cur.querySelectorAll('.cursor');c.forEach(x=>x.remove())}
  const rcNum=Number(m&&m.rc);
  const failBar=ok&&rcNum>0&&m.mode!=='discuss'&&m.mode!=='relay'&&m.mode!=='chat';
  // 会渲染失败条时不再补「（没有文本输出）」空气泡：原因、重试都在失败条里，
  // 空泡只会叠噪音（实测截图：工具行+空泡+失败条同屏三连 ✗）
  if(!state.cur&&!failBar&&(!ok||rcNum>0)){
    const txt=(m&&m.reason)?('✗ '+m.reason):(ok?'（没有文本输出）':'（连接中断，未收到输出）');
    state.cur=addAsst(txt,{model:(m&&m.model)||state.currentModel,mode:(m&&m.mode)||'agent',rc:m&&m.rc});
  }
  if(ok&&m.elapsed){
    const at=state.cur&&state.cur.querySelector('.at');
    if(at&&at.textContent){
      // 格式必须与 addAsst（历史回放）完全一致：以前实时是「(12s) / (12s，失败)」、
      // 刷新后是「(12s,成功) / (12s,失败)」，同一轮结果两个文案。
      const tail=`\n─ 完成 (${m.elapsed}s,${(m.mode==='agent'&&m.rc!==0)?'失败':'成功'}) ─`;
      at.textContent+=tail;
      appendStreamSource(at,tail); // 收尾渲染走 WeakMap 源码，尾巴也得进源码，否则会被丢掉
    }
  }
  if(state.cur){const at=state.cur.querySelector('.at');if(at)renderMarkdown(at);}
  // 不再追加「耗时/上下文/本轮成本」chips 和「候选记忆」卡：
  // usage / memoryCandidates 从来没落进消息表，刷新后整块消失——实时有、刷新无
  // 是「两个样子」最扎眼的来源。耗时已以「─ 完成 (Ns,成功) ─」写进正文（两边都有），
  // 成本和候选记忆去「用量」「记忆」页看，那里的数据是持久的。
  // 失败收尾条：成败一眼可见，失败原因直接给出，一键重试
  if(failBar){
    // 实时结束：state.lastAgentPrompt 还在内存里，重试按钮可用。
    renderRunFail({ reason, elapsed:m.elapsed, retry:true });
  }
  state.cur=null;
  state.running=false;els.send.innerHTML='➤';setStat('已连接','live');
  state.multiMode=false;state.openBubbles={};
  emitDrawEnd();   // 本轮绘制收尾：小人画完撤回右下角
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
    const kb=Math.max(1,Math.round(f.size/1024));
    const size=kb>=1024?(kb/1024).toFixed(1)+'MB':kb+'KB';
    chip.innerHTML='<span class="fname"></span><button class="fx" title="移除">×</button>';
    chip.querySelector('.fname').textContent=f.name+' · '+size;
    chip.title=f.name;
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
  // 桌面助手：只有「光喊名字不带内容」才是撒娇互动；带内容的提问一律走 Nova
  // 主模型（包含 @助手 前缀），图由主对话绘制引擎出，动画小人跑进去陪画。
  const _raw=els.input.value.trim();
  const _at=_raw.match(/^@(?:助手|她|nova|小娜|助理)[:：]?\s*$/i);
  if(_at && window.novaAssistant && window.novaAssistant.available){
    els.input.value=''; try{autoGrow()}catch(e){}
    window.novaAssistant.speak('我在呢，你说，我看着 Nova 画～'); return;
  }
  if(state.running){sendStop();return;}
  const q=els.input.value.trim();
  const hasImg=state.pendingImages.length>0;
  const hasVideo=state.pendingVideos.length>0;
  const hasFile=state.pendingFiles.length>0;
  if(!q&&!hasImg&&!hasVideo&&!hasFile)return;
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
  const fileCount=state.pendingFiles.length;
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

  // 只发文件不带文字时，气泡也给一句可读的描述，否则会是一条空消息
  const bubbleText=q||(fileCount&&!hasImg&&!hasVideo?('已发送 '+fileCount+' 个文件'):'');
  addUser((hasImg||hasVideo)?{text:bubbleText,hasImage:hasImg,images:state.pendingImages.map(i=>i.dataUrl),videos:state.pendingVideos.map(v=>v.url)}:bubbleText);
  els.input.value='';autoGrow();
  state.running=true;els.send.innerHTML='…';
  showThinking(state.curOrchestrate?'正在拆解任务…':groupAct?(discussQ!==null?'群聊讨论中…':'群聊接话中…'):'正在思考…');
  let payload;
  if(state.curOrchestrate){
    // 编排与普通发送共用消息、附件和运行状态流程，避免提前 return 造成状态不一致
    setStat('编排中','busy');
    payload={
      type:'orchestrate',prompt:q+imgAttachText,convId:state.currentConv,
      brain:state.currentModel||(()=>{try{return localStorage.getItem('nova-brain')||''}catch{return ''}})()||'nova-kernel',
      execs:['nova-kernel'],
    };
  }else if(groupAct){
    const deep = discussQ !== null;
    setStat(deep?'群聊讨论中':'群聊接话中','');
    const rounds = deep ? (state.curGroupRounds||2) : 1;
    payload={type:'discuss',agents:['nova-kernel'],prompt:deep?discussQ:q,rounds,convId:state.currentConv};
    hideDiscussBar();
  }else{
    // 默认是 Nova 内核；用户在执行器选择器里选了远程节点就用选中的那个。
    // 服务端只放行 nova-kernel 和在线的 node 类型，其它残留选值一律回落内核。
    setStat('发送中','');
    payload={type:'run',prompt:q+imgAttachText,model:state.currentModel||'nova-kernel',convId:state.currentConv};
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
    `<div class="imgthumb"><img alt="" src="${img.dataUrl}" title="点击看大图"><button type="button" class="imgx" data-rm="${i}" title="移除">✕</button></div>`
  ).join('');
  c.querySelectorAll('.imgthumb img').forEach(im=>{
    im.style.cursor='zoom-in';
    im.onclick=()=>zoomMedia(im.getAttribute('src'));
  });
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
  els.attachBtn.title=ok?'添加附件：图片 / 视频 / 文档 / 压缩包（也可直接拖进对话区）':'群聊暂不支持附件';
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
  // 首次启动引导：查后端状态，没跳过且没配模型才插入，失败静默（不挡聊天）
  try{ maybeShowOnboarding(); }catch(_){}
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

  // 单张图片入列：文件选择与粘贴板共用同一套压缩/校验逻辑
  async function addImageFile(file){
    if(!file) return false;
    if(file.size>12*1024*1024){addErr('图片过大（>12MB）：'+(file.name||'粘贴的图片'));return false;}
    try{
      let item;
      if(file.size>4*1024*1024){
        item=await compressImage(file,1024,0.82);
        if(approxBytes(item.dataUrl)>2*1024*1024){addErr('图片过大：'+(file.name||'粘贴的图片'));return false;}
      }else{
        item=await readAsDataURL(file);
      }
      state.pendingImages.push(item);
      return true;
    }catch(err){addErr('图片处理失败：'+(err&&err.message||err));return false;}
  }

  // 粘贴板里的图片：Ctrl+V 直接进待发送列表。
  // 用户原话「浏览器对话框不能粘贴截图」——之前只认文件选择器，剪贴板里
  // 的 image/png 压根没人接，所以截图后只能先存盘再点附件。
  if(els.input){
    els.input.addEventListener('paste',async e=>{
      const cd=e.clipboardData;
      if(!cd||!cd.items)return;
      const imgs=[];
      for(const it of cd.items){
        if(it.kind==='file'&&/^image\//i.test(it.type||'')){
          const f=it.getAsFile();
          if(f)imgs.push(f);
        }
      }
      if(!imgs.length)return;          // 纯文本粘贴走默认行为，别拦
      e.preventDefault();
      let ok=0;
      for(const f of imgs){ if(await addImageFile(f)) ok++; }
      if(ok){renderImgPreview();updateImgBtnState();}
    });
    // 拖拽图片进输入框，同样收下（和粘贴同一套逻辑）
    els.input.addEventListener('drop',async e=>{
      const files=Array.from((e.dataTransfer&&e.dataTransfer.files)||[]);
      if(!files.length)return;
      const imgs=files.filter(f=>/^image\//i.test(f.type||''));
      if(!imgs.length)return;
      e.preventDefault();
      let ok=0;
      for(const f of imgs){ if(await addImageFile(f)) ok++; }
      if(ok){renderImgPreview();updateImgBtnState();}
    });
  }

  // 统一的「收文件」入口：文件选择器、拖拽、粘贴都走这里，避免三条路径
  // 各写一套分流逻辑（之前只有选择器一条路径，还带着 accept 白名单）。
  async function intakeFiles(list){
    const files=Array.from(list||[]);
    if(!files.length)return 0;
    let added=0;
    for(const file of files){
      const isVid=/^(video\/)/.test(file.type||'')||/\.(mp4|webm|mov|ogg|ogv|m4v)$/i.test(file.name||'');
      if(isVid){
        if(file.size>80*1024*1024){addErr('视频过大（>80MB），请压缩后重试：'+file.name);continue;}
        try{
          const {dataUrl}=await readAsDataURL(file);
          const dataB64=dataUrl.slice(dataUrl.indexOf(',')+1);
          const r=await api.upload(file.name,dataB64,file.type||'video/mp4');
          if(r&&r.url){state.pendingVideos.push({url:r.url,name:file.name});added++;}
          else addErr('视频上传失败：'+file.name);
        }catch(err){addErr('视频上传出错：'+(err&&err.message||err));}
      }else if(file.type&&file.type.startsWith('image/')){
        if(await addImageFile(file))added++;
      }else{
        // 其它任意文件（文档/代码/压缩包/音频）：文本类小文件在发送时直接注入
        // 内容，其余上传后带路径。这里只入列，统一在 submit 里处理，避免重复上传。
        if(file.size>40*1024*1024){addErr('文件过大（>40MB）：'+file.name);continue;}
        state.pendingFiles.push({file,name:file.name,size:file.size,kind:'file'});
        added++;
      }
    }
    renderImgPreview();
    renderVidPreview();
    renderFilePreview();
    updateImgBtnState();
    return added;
  }

  // 附件按钮：点开系统选择器（不限类型，按类型自动分流）
  if(els.attachBtn&&els.attachInput){
    els.attachBtn.onclick=()=>{
      if(els.attachBtn.disabled){addErr('当前模式不支持附件');return;}
      els.attachInput.value=''; // 允许重选同一文件
      els.attachInput.click();
    };
    els.attachInput.onchange=async e=>{
      await intakeFiles(e.target.files);
      e.target.value='';
    };
  }

  // 拖拽上传：整页可落（拖文件时盖一层提示，松手即入列）
  let dragDepth=0;
  const hasFiles=e=>!!(e.dataTransfer&&Array.from(e.dataTransfer.types||[]).includes('Files'));
  const mask=()=>document.getElementById('dropMask');
  window.addEventListener('dragenter',e=>{
    if(!hasFiles(e))return;
    e.preventDefault();
    dragDepth++;
    document.body.classList.add('nx-drop');
    const m=mask(); if(m)m.classList.add('on');
  });
  window.addEventListener('dragover',e=>{
    if(!hasFiles(e))return;
    e.preventDefault();
    e.dataTransfer.dropEffect='copy';
  });
  window.addEventListener('dragleave',e=>{
    if(!hasFiles(e))return;
    dragDepth=Math.max(0,dragDepth-1);
    if(!dragDepth){document.body.classList.remove('nx-drop');const m=mask();if(m)m.classList.remove('on');}
  });
  window.addEventListener('drop',async e=>{
    if(!hasFiles(e))return;
    e.preventDefault();
    dragDepth=0;
    document.body.classList.remove('nx-drop');
    const m=mask(); if(m)m.classList.remove('on');
    const n=await intakeFiles(e.dataTransfer.files);
    if(n)els.input&&els.input.focus();
  });
  updateImgBtnState();
}
