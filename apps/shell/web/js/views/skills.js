/* ===== 快捷指令 skill（通用指令 + Hermes 原生技能 两层）===== */
import { state, els } from '../state.js';
import { esc } from '../utils.js';
import { api } from '../api.js';
import { openModal, closeModal } from '../modal.js';
import { addErr, setExpandTarget } from './chat.js';

export async function loadSkills(){try{const r=await api.skills();state.skills=await r;}catch{state.skills=[]}}
export async function loadHermesSkills(){try{const r=await api.hermesSkills();state.hermesSkills=await r;}catch{state.hermesSkills=[]}}

function applySkill(s,type){
  if(!s)return;
  if(type==='hermes'){
    state.pendingSkill=s.id;
    setExpandTarget('', '已选技能「'+s.name+'」，输入你的想法后发送');
  }else{
    state.pendingSkill=null;
    setExpandTarget(s.prompt||'','');
  }
}
export { applySkill };

let _spRender=null; // 当前 picker 的渲染函数，供外部实时过滤

export function openSkillPicker(onCloseOverride, initialQuery){
  if(state.skillPickerOpen)return;
  state.skillPickerOpen=true;
  Promise.all([loadSkills(),loadHermesSkills()]).then(()=>{
    const cats={};
    state.hermesSkills.forEach(s=>{const k=s.cat||'其他';(cats[k]=cats[k]||[]).push({...s,_t:'hermes'});});
    state.spGroups=[];
    Object.keys(cats).sort((a,b)=>a.localeCompare(b)).forEach(c=>state.spGroups.push({cat:c,items:cats[c]}));
    state.spGroups.push({cat:'通用指令',items:state.skills.map(s=>({...s,_t:'custom'}))});
    openModal('技能 / 指令',
      '<div class="skillpicker"><div class="sp-search"><input id="spSearch" placeholder="搜索技能 / 指令…"><span class="sp-count" id="spCount"></span></div><div class="sp-list" id="spList"></div></div>',
      '', ()=>{state.skillPickerOpen=false;_spRender=null;if(onCloseOverride)onCloseOverride();});
    const render=()=>{
      const q=(document.getElementById('spSearch').value||'').toLowerCase().trim();
      const total=state.spGroups.reduce((a,g)=>a+g.items.length,0);
      document.getElementById('spCount').textContent=total+' 项';
      let html='';
      state.spGroups.forEach(g=>{
        const items=q?g.items.filter(i=>(i.name||'').toLowerCase().includes(q)||(i.desc||'').toLowerCase().includes(q)):g.items;
        if(!items.length)return;
        html+='<div class="sp-cat" data-cat="'+esc(g.cat)+'"><span>'+esc(g.cat)+'</span><span class="sp-cnt">'+items.length+' <span class="sp-arrow">▼</span></span></div>';
        html+=items.map(i=>'<div class="sp-item" data-t="'+i._t+'" data-id="'+esc(i.id)+'"><div style="flex:1"><div style="font-weight:600;font-size:13px">'+esc(i.name)+'</div><div class="od">'+esc(i.desc||'')+'</div></div></div>').join('');
      });
      document.getElementById('spList').innerHTML=html||'<div class="sp-empty">没有匹配的技能</div>';
      document.getElementById('spList').querySelectorAll('.sp-cat').forEach(el=>{
        el.onclick=()=>{
          el.classList.toggle('collapsed');
          let n=el.nextElementSibling;
          while(n&&!n.classList.contains('sp-cat')){n.style.display=el.classList.contains('collapsed')?'none':'';n=n.nextElementSibling;}
        };
      });
      document.getElementById('spList').querySelectorAll('.sp-item').forEach(el=>{
        el.onclick=()=>{
          const t=el.dataset.t;
          const s=(t==='hermes'?state.hermesSkills:state.skills).find(x=>x.id===el.dataset.id);
          closeModal();applySkill(s,t);
        };
      });
    };
    render();
    const sb=document.getElementById('spSearch');
    sb.addEventListener('input',render);
    _spRender=render;
    // 外部带初始过滤词打开（如输入框里已敲了 /xxx）
    if(initialQuery){sb.value=initialQuery;render();}
  });
}

// 输入框继续敲字时，把 / 后面的词同步进 picker 过滤
export function syncSkillPicker(q){
  if(!state.skillPickerOpen||!_spRender)return;
  const sb=document.getElementById('spSearch');
  if(sb&&sb.value!==q){sb.value=q;_spRender();}
}

// 非 / 文本时收起 picker（恢复 onClose 逻辑，主输入框直接关，大编辑框重开）
export function closeSkillPicker(){
  if(!state.skillPickerOpen)return;
  _spRender=null;
  closeModal();
}

/* ===== 快捷指令管理（供设置页调用）===== */
export async function renderSkillMgr(){
  try{const r=await api.skills();state.skills=await r;}catch{}
  document.getElementById('skillMgr').innerHTML=state.skills.map(s=>
    '<div class="skillrow"><div><div class="skn">'+esc(s.name)+'</div><div class="skd">'+esc(s.desc||s.prompt||'')+'</div></div>'+
    '<button data-edit="'+esc(s.id)+'">编辑</button><button class="del" data-del="'+esc(s.id)+'">删除</button></div>').join('')||'<div class="lbl" style="color:var(--muted)">暂无指令</div>';
  document.getElementById('skillMgr').querySelectorAll('[data-del]').forEach(b=>b.onclick=()=>{state.skills=state.skills.filter(x=>x.id!==b.dataset.del);saveSkills()});
  document.getElementById('skillMgr').querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>editSkill(state.skills.find(x=>x.id===b.dataset.edit)));
}

export async function saveSkills(){
  await api.putSkills(state.skills);
  renderSkillMgr();document.getElementById('skillMsg').style.display='block';setTimeout(()=>document.getElementById('skillMsg').style.display='none',2000);
}

function editSkill(s){
  if(!s)return;
  openModal('编辑指令',
    '<div class="mfield"><label>名称</label><input id="skName" value="'+esc(s.name||'')+'"></div>'+
    '<div class="mfield"><label>描述</label><input id="skDesc" value="'+esc(s.desc||'')+'"></div>'+
    '<div class="mfield"><label>指令内容（发送给 agent）</label><textarea id="skPrompt" rows="4" style="width:100%;background:var(--bg2);border:1px solid var(--border);border-radius:8px;padding:8px;color:var(--text);font-size:12px">'+esc(s.prompt||'')+'</textarea></div>',
    '<button class="btn-ghost" id="skCancel">取消</button><button class="btn-primary" id="skSave">保存</button>');
  document.getElementById('skCancel').onclick=closeModal;
  document.getElementById('skSave').onclick=()=>{
    s.name=document.getElementById('skName').value.trim()||s.name;
    s.desc=document.getElementById('skDesc').value.trim();
    s.prompt=document.getElementById('skPrompt').value;
    closeModal();saveSkills();
  };
}

export function initSkills(){
  // 预加载两层技能，设置页与技能视图共用同一份 state；
  // 设置页「＋新增指令」按钮由 settings.js 绑定。
  loadSkills();
  loadHermesSkills();
}