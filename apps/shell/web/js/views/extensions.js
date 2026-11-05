/* ===== 扩展视图：技能列表（rail）+ MCP 服务列表（rail）===== */
import { state } from '../state.js';
import { esc } from '../utils.js';
import { api } from '../api.js';
import { switchView, setExpandTarget } from './chat.js';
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

/* ---- MCP 视图：真实连接状态 / 工具发现 / 启停 / 适配器生成 ---- */
function scaffoldFormHtml(){
  return '<div class="scbox"><div class="sc-title">从目标系统生成 MCP 适配器</div>'+
    '<div class="sc-row"><input id="scName" placeholder="适配器名称（字母数字连字符，如 loan-system）"></div>'+
    '<div class="sc-row"><input id="scTarget" placeholder="目标系统地址（http://…，可空）"></div>'+
    '<div class="sc-row"><textarea id="scDesc" rows="2" placeholder="系统说明 / 要暴露哪些业务接口（可空，之后用 AI 填充）"></textarea></div>'+
    '<button class="btn" id="scGo">生成脚手架并注册</button><span id="scOut" style="margin-left:10px;color:var(--muted);font-size:12px"></span></div>';
}

function bindScaffoldForm(host){
  const go=document.getElementById('scGo');
  if(!go)return;
  go.onclick=async()=>{
    const out=document.getElementById('scOut');
    const name=(document.getElementById('scName').value||'').trim();
    const target=(document.getElementById('scTarget').value||'').trim();
    const desc=(document.getElementById('scDesc').value||'').trim();
    if(!name){out.textContent='请先填名称';return;}
    out.textContent='生成中…';
    try{
      const r=await api.mcpScaffold({name,target,desc});
      out.textContent='已生成并注册 → '+r.serverPath;
      setTimeout(loadMcpView,1200);
    }catch(e){ out.textContent='失败：'+(e&&e.message||e); }
  };
}

function aiFillButton(s){
  if(s.source!=='nova-scaffold')return '';
  const serverPath=(s.args&&s.args[0])||'';
  return '<button class="btn" data-fill="'+esc(s.name)+'" data-path="'+esc(serverPath)+'">用 AI 填充业务逻辑</button>';
}

export async function loadMcpView(){
  const list=document.getElementById('mcpList');
  if(!list)return;
  try{
    const r=await api.mcp();
    const servers=(r&&r.servers)||[];
    if(!servers.length){
      list.innerHTML=scaffoldFormHtml()+
        '<div class="empty" style="padding:18px 22px;color:var(--muted)">还没有已注册的 MCP 服务。'+
        '生成适配器后会自动出现在这里；也可配置 ~/.hermes/config.yaml 的 mcp_servers 段。</div>';
      bindScaffoldForm(list);
      return;
    }
    list.innerHTML=scaffoldFormHtml()+
      '<div style="padding:8px 0 14px"><button class="btn" id="mcpProbeBtn">探测连通性并列出工具</button>'+
      '<span id="mcpProbeOut" style="margin-left:12px;color:var(--muted);font-size:12px"></span></div>'+
      servers.map(s=>{
        const where=s.command?('命令：<code>'+esc(s.command)+' '+esc((s.args||[]).join(' '))+'</code>'):('地址：<code>'+esc(s.url||'')+'</code>');
        const desc=s.desc?(' · '+esc(s.desc)):'';
        return '<div class="mcprow"><div class="mcp-top"><span class="mcp-name">'+esc(s.name)+'</span>'+
          '<span class="svc-tag">'+esc(s.transport||'')+'</span>'+
          aiFillButton(s)+
          '<button class="btn" data-toggle="'+esc(s.name)+'" data-on="'+(s.enabled?1:0)+'">'+(s.enabled?'停用':'启用')+'</button></div>'+
          '<div class="svc-desc">'+where+desc+' · 来源 '+esc(s.source||'')+'</div></div>';
      }).join('');
    bindScaffoldForm(list);
    list.querySelectorAll('[data-fill]').forEach(b=>b.onclick=()=>{
      const name=b.dataset.fill, p=b.dataset.path;
      switchView('Chat');
      setExpandTarget('请把 MCP 适配器「'+name+'」的业务逻辑填充完整。适配器文件：'+(p||('data/mcp-servers/'+name+'/server.js'))+
        '。要求：1) 补充 TOOLS 定义（每个目标系统业务接口一个 tool，带清晰 inputSchema）；2) 在 callTool() 里按 tool name 分发实现，'+
        '保持 stdio JSON-RPC 2.0 协议与现有 echo/http_get 骨架不变；3) 改完用 echo 和 tools/list 自测协议可用。','');
    });
    list.querySelectorAll('[data-toggle]').forEach(b=>b.onclick=async()=>{
      try{ await api.mcpEnable(b.dataset.toggle, b.dataset.on!=='1'); loadMcpView(); }catch(e){}
    });
    const probe=document.getElementById('mcpProbeBtn');
    if(probe)probe.onclick=async()=>{
      const out=document.getElementById('mcpProbeOut');
      out.textContent='探测中…';
      try{
        const d=await api.mcpProbe();
        out.textContent=d.connected+'/'+d.configured+' 连通，共 '+d.toolCount+' 个工具'+
          (d.servers||[]).map(x=>'；'+x.name+'：'+(x.ok?((x.tools||[]).length+' 工具'):(x.error||'失败'))).join('');
      }catch(e){ out.textContent='探测失败：'+(e&&e.message||e); }
    };
  }catch(e){
    list.innerHTML='<div class="empty">MCP 配置读取失败：'+esc(e&&e.message||e)+'</div>';
  }
}

/* ---- 记忆视图返回设置 ---- */
export function bindMemoryBack(){
  const b=document.getElementById('memBack');
  if(b)b.onclick=()=>switchView('Settings');
}
