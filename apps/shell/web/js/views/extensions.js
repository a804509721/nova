/* ===== 扩展视图：技能列表（rail）+ MCP 服务列表（rail）===== */
import { state } from '../state.js';
import { esc } from '../utils.js';
import { api } from '../api.js';
import { switchView } from './chat.js';
import { applySkill, loadSkills, loadHermesSkills } from './skills.js';

/* ---- 技能视图：Hermes 原生技能 + 通用指令，点击即回聊天填充 ---- */
let skillViewLoaded = false;

export async function initSkillsView(){
  const list=document.getElementById('skillViewList');
  if(!list)return;
  if(!skillViewLoaded){
    await Promise.all([loadSkills(),loadHermesSkills()]);
    skillViewLoaded=true;
  }
  renderSkillView();
  const search=document.getElementById('skillViewSearch');
  if(search&&!search._bound){search._bound=true;search.addEventListener('input',renderSkillView);}
}

function renderSkillView(){
  const list=document.getElementById('skillViewList');
  if(!list)return;
  const q=(document.getElementById('skillViewSearch')?.value||'').toLowerCase().trim();
  const hermes=state.hermesSkills.filter(s=>!q||(s.name||'').toLowerCase().includes(q)||(s.desc||'').toLowerCase().includes(q));
  const custom=state.skills.filter(s=>!q||(s.name||'').toLowerCase().includes(q)||(s.desc||'').toLowerCase().includes(q)||(s.prompt||'').toLowerCase().includes(q));
  let html='';
  if(hermes.length){
    html+='<div class="sp-cat"><span>Hermes 技能</span><span class="sp-cnt">'+hermes.length+'</span></div>';
    html+=hermes.map(s=>skillRow(s,'hermes')).join('');
  }
  if(custom.length){
    html+='<div class="sp-cat"><span>通用指令（/ 触发）</span><span class="sp-cnt">'+custom.length+'</span></div>';
    html+=custom.map(s=>skillRow(s,'custom')).join('');
  }
  list.innerHTML=html||'<div class="empty">没有匹配的技能</div>';
  list.querySelectorAll('.svc-row').forEach(el=>{
    el.onclick=()=>{
      const t=el.dataset.t;
      const s=(t==='hermes'?state.hermesSkills:state.skills).find(x=>x.id===el.dataset.id);
      applySkill(s,t);
      switchView('Chat');
    };
  });
}

function skillRow(s,type){
  const tag=type==='hermes'?'<span class="svc-tag">技能</span>':'<span class="svc-tag custom">指令</span>';
  return '<div class="svc-row" data-t="'+type+'" data-id="'+esc(s.id)+'">'+
    '<div style="flex:1;min-width:0"><div class="svc-name">'+esc(s.name||'')+' '+tag+'</div>'+
    '<div class="svc-desc">'+esc(s.desc||s.prompt||'')+'</div></div>'+
    '<span class="svc-go">使用 ›</span></div>';
}

/* ---- MCP 视图：读内核配置的 mcp_servers（只读） ---- */
export async function loadMcpView(){
  const list=document.getElementById('mcpList');
  if(!list)return;
  try{
    const r=await api.mcp();
    const servers=(r&&r.servers)||[];
    if(!servers.length){
      list.innerHTML='<div class="empty" style="padding:24px 22px;color:var(--muted)">未配置任何 MCP 服务。在 ~/.hermes/config.yaml 或 ~/.devagent/config.yaml 的 mcp_servers 段添加后重启生效。</div>';
      return;
    }
    list.innerHTML=servers.map(s=>{
      const where=s.command?('命令：<code>'+esc(s.command)+' '+esc((s.args||[]).join(' '))+'</code>'):('地址：<code>'+esc(s.url||'')+'</code>');
      return '<div class="mcprow"><div class="mcp-top"><span class="mcp-name">'+esc(s.name)+'</span>'+
        '<span class="svc-tag">'+esc(s.source||'')+'</span></div>'+
        '<div class="svc-desc">'+where+'</div></div>';
    }).join('');
  }catch(e){
    list.innerHTML='<div class="empty">MCP 配置读取失败：'+esc(e&&e.message||e)+'</div>';
  }
}

/* ---- 记忆视图返回设置 ---- */
export function bindMemoryBack(){
  const b=document.getElementById('memBack');
  if(b)b.onclick=()=>switchView('Settings');
}
