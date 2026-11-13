/* ===== 文件浏览 + 项目工作区 ===== */
import { els } from '../state.js';
import { esc, fmtSize, fileIcon } from '../utils.js';
import { api } from '../api.js';
import { openModal } from '../modal.js';

/* ===== 项目（工作区）管理 ===== */
let projData = { current: null, projects: [] };

export async function loadProjects(){
  try{
    const d = await api.projects();
    projData = d;
    const cur = d.projects.find(p=>p.id===d.current);
    els.projName.textContent = cur ? cur.name : '工作区';
    renderProjList();
  }catch(e){}
}

function renderProjList(){
  const l = els.projList;
  if(!l) return;
  if(!projData.projects.length){ l.innerHTML='<div class="empty"><span class="eico">📦</span>暂无项目，点下方新建</div>'; return; }
  l.innerHTML = projData.projects.map(p=>{
    const cur = p.id===projData.current;
    return '<div class="projitem'+(cur?' sel':'')+'" data-id="'+esc(p.id)+'">'+
      '<span class="pi-ico">📁</span>'+
      '<span class="pi-name">'+esc(p.name)+'</span>'+
      '<span class="pi-meta">'+(p.fileCount||0)+' 文件'+(p.hasGit?' · git':'')+'</span>'+
      (cur?'<span class="pi-tag">当前</span>':'')+
      '<button class="pi-ren" data-ren="'+esc(p.id)+'" title="重命名项目">✎</button>'+
      '<button class="pi-del" data-del="'+esc(p.id)+'" title="删除项目">✕</button>'+
      '</div>';
  }).join('');
  l.querySelectorAll('.projitem').forEach(el=>{
    el.onclick=e=>{
      if(e.target.dataset.del){ deleteProject(e.target.dataset.del); return; }
      if(e.target.dataset.ren){ renameProject(e.target.dataset.ren); return; }
      switchProject(el.dataset.id);
    };
  });
}

// 重命名项目：/api/projects/:id (PUT) 后端一直有，界面上只能新建和删除。
async function renameProject(id){
  const p = projData.projects.find(x=>x.id===id);
  const name = prompt('新的项目名', p ? p.name : '');
  if(!name || !name.trim() || (p && name.trim()===p.name)) return;
  try{
    await api.putProject(id, { name: name.trim() });
    const r = await api.projects();
    projData.projects = r.projects || projData.projects;
    projData.current = r.current || projData.current;
    renderProjList();
    if(els.projName && p && p.id===projData.current) els.projName.textContent = name.trim();
  }catch(e){ alert('重命名失败：'+((e&&e.message)||e)); }
}

async function switchProject(id){
  if(id===projData.current) return;
  await api.setCurrentProject(id);
  projData.current = id;
  const cur = projData.projects.find(p=>p.id===id);
  els.projName.textContent = cur?cur.name:'工作区';
  renderProjList();
  els.projMenu.style.display='none';
  loadFiles('');
}

async function createProject(){
  const name = prompt('项目名称（中文/字母/数字）','');
  if(!name) return;
  const desc = prompt('项目描述（可选）','')||'';
  const r = await api.newProject({name, desc});
  if(r.error){ alert(r.error); return; }
  // 新建后立即切换服务端当前项目，避免名称已变但文件列表仍停留在旧项目
  await api.setCurrentProject(r.id);
  await loadProjects();
  const cur = projData.projects.find(p=>p.id===r.id);
  if(cur){ projData.current = r.id; els.projName.textContent=cur.name; }
  els.projMenu.style.display='none';
  loadFiles('');
}

async function deleteProject(id){
  const p = projData.projects.find(x=>x.id===id);
  if(!p) return;
  if(!confirm('删除项目「'+p.name+'」？仅移除项目记录，目录文件保留。')) return;
  await api.delProject(id);
  await loadProjects();
  els.projMenu.style.display='none';
  loadFiles('');
}

export function initProjects(){
  if(!els.projName) return;
  els.projName.onclick=()=>{ els.projMenu.style.display = els.projMenu.style.display==='none'?'block':'none'; renderProjList(); };
  document.getElementById('newProject').onclick=createProject;
  // 项目列表里长按删除：给 projitem 加删除按钮（重建时）
}

export async function loadFiles(dir){
  dir=dir||'';
  els.fileHead.dataset.cwd=dir;
  els.fileList.innerHTML='<div class="empty"><span class="eico">⏳</span>加载中…</div>';
  try{
    const r=await api.files(dir);
    const d=await r;
    if(d.error){els.fileList.innerHTML='<div class="empty"><span class="eico">⚠️</span>'+esc(d.error)+'</div>';return}
    const parts=dir?dir.split('/'):[];
    let acc='';
    els.fileHead.innerHTML='<span class="crumb" data-dir="">工作区</span>'+parts.map(p=>{
      acc=acc?acc+'/'+p:p;
      return '<span class="crumbsep">/</span><span class="crumb" data-dir="'+esc(acc)+'">'+esc(p)+'</span>';
    }).join('');
    els.fileHead.querySelectorAll('.crumb').forEach(c=>c.onclick=()=>loadFiles(c.dataset.dir));
    if(!d.entries||!d.entries.length){els.fileList.innerHTML='<div class="empty"><span class="eico">🗂️</span>空目录</div>';return}
    els.fileList.innerHTML=d.entries.map(e=>
      '<div class="fileitem" data-path="'+esc(e.path)+'" data-dir="'+(e.dir?1:0)+'">'+
      '<span class="fi">'+fileIcon(e)+'</span><span class="fn">'+esc(e.name)+'</span>'+
      '<span class="fs">'+(e.dir?'目录':fmtSize(e.size))+'</span></div>').join('');
    els.fileList.querySelectorAll('.fileitem').forEach(el=>{
      el.onclick=()=>{ if(el.dataset.dir==='1')loadFiles(el.dataset.path); else openFile(el.dataset.path); };
    });
  }catch(e){els.fileList.innerHTML='<div class="empty"><span class="eico">⚠️</span>加载失败</div>'}
}

export async function openFile(path){
  const ext=(String(path).split('.').pop()||'').toLowerCase();
  const vidExt=['mp4','webm','mov','ogg','ogv','m4v'];
  const imgExt=['gif','jpg','jpeg','png','webp'];
  if(vidExt.includes(ext)||imgExt.includes(ext)){
    const url='/api/raw?path='+encodeURIComponent(path)+(window.NOVA_TOKEN?'&token='+encodeURIComponent(window.NOVA_TOKEN):'');
    const inner = vidExt.includes(ext)
      ? '<video class="msgvideo" style="max-width:100%;max-height:70vh" controls preload="metadata" playsInline src="'+url+'"></video>'
      : '<img class="fimg" src="'+url+'" alt="" style="max-width:100%;max-height:70vh;border-radius:8px;display:block">';
    openModal('查看：'+esc(path.split('/').pop()),'<div style="max-width:92vw">'+inner+'</div>');
    return;
  }
  try{
    const r=await api.fileRead(path);
    const d=await r;
    if(d.error||d.content===undefined){openModal('查看文件','<div class="filecode">'+esc(d.error||'无法读取')+'</div>');return}
    openModal('编辑：'+esc(d.name),
      '<textarea id="fileEditor" style="width:100%;min-height:52vh;background:var(--surface,#0c1524);color:var(--fg,#dce6f5);border:1px solid #25344c;border-radius:8px;padding:12px;font:12px/1.6 monospace">'+esc(d.content)+'</textarea>',
      '<button class="btn-primary" id="fileSaveBtn">保存</button>');
    const sv=document.getElementById('fileSaveBtn');
    if(sv)sv.onclick=async()=>{
      const ed=document.getElementById('fileEditor');
      if(!ed)return;
      sv.textContent='保存中…';
      try{ await api.fileWrite(path, ed.value); sv.textContent='已保存'; }
      catch(e){ sv.textContent='保存失败：'+(e&&e.message||e); }
    };
  }catch(e){openModal('查看文件','<div class="filecode">加载失败</div>')}
}