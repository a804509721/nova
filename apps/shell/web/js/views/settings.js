/* ===== 设置：菜单导航 + 各子页 ===== */
import { state, els } from '../state.js';
import { esc, fmtTime } from '../utils.js';
import { api } from '../api.js';
import { openModal, closeModal } from '../modal.js';
import { addErr, switchView } from './chat.js';
import { renderModelSel, buildSheet } from './conv.js';
import { renderSkillMgr, saveSkills } from './skills.js';

export function showSettingsMenu(){
  els.settingsMenuView.style.display='';
  els.settingsPage.style.display='none';
}

export function showSettingsPage(name){
  els.settingsMenuView.style.display='none';
  const P=els.settingsPage;P.style.display='';
  if(name==='agents'){P.innerHTML=agentsPageHTML();bindAgentsPage();}
  else if(name==='models'){P.innerHTML=modelsPageHTML();bindModelsPage();}
  else if(name==='nodes'){P.innerHTML=nodesPageHTML();renderNodesPage();}
  else if(name==='prefs'){P.innerHTML=prefsPageHTML();bindPrefsPage();}
  else if(name==='memory'){switchView('Memory');return;}
  else if(name==='identity'){P.innerHTML=identityPageHTML();bindIdentityPage();}
  else if(name==='snapshots'){P.innerHTML=snapshotsPageHTML([]);bindSnapshotsPage();}
  else if(name==='usage'){P.innerHTML=usagePageHTML();bindUsagePage();}
  else if(name==='appr'){P.innerHTML=apprPageHTML();bindApprPage();}
  else if(name==='skills'){P.innerHTML=skillsPageHTML();bindSkillsPage();}
  else if(name==='cron'){P.innerHTML=cronPageHTML();bindCronPage();}
  else if(name==='gateway'){P.innerHTML=gatewayPageHTML();bindGatewayPage();}
  else if(name==='novel'){P.innerHTML=novelPageHTML();novelPageInit();}
  else if(name==='dsh'){P.innerHTML=dshPageHTML();}
  else if(name==='about'){P.innerHTML=aboutPageHTML();}
}

function pageHead(title){return '<div class="setback"><button class="backbtn" onclick="showSettingsMenu()">‹</button><h3>'+title+'</h3></div>';}

/* ---- 用量统计：近 14 天 token 消耗，按天 + 按模型 ---- */
function fmtTok(n){
  if(n>=1e6)return (n/1e6).toFixed(1)+'M';
  if(n>=1e3)return (n/1e3).toFixed(1)+'k';
  return String(n||0);
}
function usagePageHTML(){
  return pageHead('用量统计')+
    '<div class="usage-wrap" id="usageWrap"><div class="empty" style="padding:40px 0;text-align:center;color:var(--muted)">加载中…</div></div>';
}
function bindUsagePage(){
  const W=document.getElementById('usageWrap');
  api.usageSummary().then(s=>{
    const t=s.totals||{};
    const maxDay=Math.max(1,...(s.byDay||[]).map(d=>d.total));
    let h='<div class="usage-cards">'+
      '<div class="ucard"><div class="ucl">总 tokens（14 天）</div><div class="ucv">'+fmtTok(t.total)+'</div></div>'+
      '<div class="ucard"><div class="ucl">真实调用</div><div class="ucv">'+(t.calls||0)+'</div>'+(t.estimatedCalls?'<div class="ucs">另有 '+t.estimatedCalls+' 次估算（不计入）</div>':'')+'</div>'+
      '<div class="ucard"><div class="ucl">平均延迟</div><div class="ucv">'+(t.avgLatencyMs?(t.avgLatencyMs/1000).toFixed(1)+'s':'—')+'</div></div>'+
    '</div>';
    h+='<div class="card" style="padding:14px;margin-bottom:12px"><div class="lbl" style="margin-bottom:10px">按天（近 14 天）</div>'+
      '<div class="usage-bars">'+(s.byDay||[]).map(d=>{
        const hh=Math.round(d.total/maxDay*100);
        return '<div class="ubar" title="'+d.date+' · in '+fmtTok(d.in)+' / out '+fmtTok(d.out)+'">'+
          '<div class="ubar-in" style="height:'+Math.round(d.in/maxDay*100)+'%"></div>'+
          '<div class="ubar-out" style="height:'+Math.round(d.out/maxDay*100)+'%"></div>'+
          '<span class="ubar-d">'+d.date.slice(5)+'</span></div>';
      }).join('')+'</div>'+
      '<div class="usage-legend"><span><i class="lg-in"></i>输入</span><span><i class="lg-out"></i>输出</span></div></div>';
    h+='<div class="card" style="padding:14px"><div class="lbl" style="margin-bottom:8px">按模型</div>'+
      ((s.byModel&&s.byModel.length)?'<table class="utable"><thead><tr><th>模型</th><th>输入</th><th>输出</th><th>调用</th><th>均延迟</th></tr></thead><tbody>'+
        s.byModel.map(m=>'<tr><td class="um">'+esc(m.model)+'</td><td>'+fmtTok(m.in)+'</td><td>'+fmtTok(m.out)+'</td><td>'+(m.calls+(m.estimatedCalls?'+e':''))+'</td><td>'+(m.avgLatencyMs?(m.avgLatencyMs/1000).toFixed(1)+'s':'—')+'</td></tr>').join('')+
      '</tbody></table>':'<div class="empty">暂无用量记录，跑一次任务即会入账</div>')+'</div>';
    W.innerHTML=h;
  }).catch(e=>{
    W.innerHTML='<div class="empty" style="padding:30px;text-align:center;color:var(--muted)">加载失败：'+esc(String(e.message||e))+'</div>';
  });
}

/* ---- DeepSeek Harness (dsh) ---- */
function dshPageHTML(){
  return pageHead('DeepSeek Harness')+
    '<div style="border-radius:12px;overflow:hidden;border:1px solid var(--border);background:#0d0d14">'+
      '<iframe src="/dsh/" style="width:100%;height:80vh;border:0;background:#0d0d14" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation"></iframe>'+
    '</div>';
}

/* ---- 小说工作台 ---- */
function novelPageHTML(){
  return pageHead('小说工作台')+
    // Tab 切换
    '<div style="display:flex;gap:6px;margin-bottom:12px">'+
      '<div class="mtab on" id="novelTabO" onclick="novelTab(0)">📊 概览</div>'+
      '<div class="mtab" id="novelTabF" onclick="novelTab(1)">🖥 完整面板</div>'+
    '</div>'+
    '<div id="novelOverview"></div>'+
    '<div id="novelFull" style="display:none"></div>';
}

/* 小说工作台 Tab 切换 */
function novelTab(idx){
  const o=document.getElementById('novelOverview'), f=document.getElementById('novelFull');
  const to=document.getElementById('novelTabO'), tf=document.getElementById('novelTabF');
  if(!o||!f) return;
  if(idx===0){ o.style.display=''; f.style.display='none'; to.classList.add('on'); tf.classList.remove('on'); novelPageInit(); }
  else{
    o.style.display='none'; f.style.display='';
    to.classList.remove('on'); tf.classList.add('on');
    // 懒加载 iframe
    if(!f.innerHTML){
      f.innerHTML = '<div style="border-radius:12px;overflow:hidden;border:1px solid var(--border);background:#0d0d14">'+
        '<iframe src="/novel/" style="width:100%;height:74vh;border:0;background:#0d0d14" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"></iframe>'+
        '</div>';
    }
  }
}

/* 小说工作台初始化：拉取项目数据渲染 */
function novelPageInit(){
  const root = document.getElementById('novelOverview');
  if(!root) return;
  // 封面渐变头图
  root.innerHTML =
    '<div style="border-radius:16px;overflow:hidden;border:1px solid var(--border);margin-bottom:14px;position:relative;background:linear-gradient(135deg,#1a1030 0%,#0f1a2e 45%,#101a22 100%)">'+
      '<div style="position:absolute;inset:0;background:radial-gradient(700px 300px at 85% -20%,rgba(167,139,250,.25),transparent 60%),radial-gradient(500px 260px at -10% 110%,rgba(125,211,252,.15),transparent 60%)"></div>'+
      '<div style="position:relative;padding:22px 18px;display:flex;align-items:center;gap:16px">'+
        '<div style="width:64px;height:88px;border-radius:10px;flex-shrink:0;background:linear-gradient(160deg,#2a1a4d,#0e2a3a);border:1px solid rgba(167,139,250,.4);display:flex;align-items:center;justify-content:center;font-size:30px;box-shadow:0 8px 24px rgba(0,0,0,.4)">📖</div>'+
        '<div style="flex:1;min-width:0">'+
          '<div style="font-size:20px;font-weight:800;letter-spacing:.5px">概念空间</div>'+
          '<div style="font-size:12px;color:var(--muted);margin-top:4px">第一卷 · 雾隐车站之旅</div>'+
          '<div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">'+
            '<span style="font-size:10px;padding:3px 8px;border-radius:6px;background:rgba(167,139,250,.18);color:#c4b5fd;border:1px solid rgba(167,139,250,.35);font-weight:600">规则怪谈</span>'+
            '<span style="font-size:10px;padding:3px 8px;border-radius:6px;background:rgba(125,211,252,.16);color:#bae6fd;border:1px solid rgba(125,211,252,.3);font-weight:600">都市脑洞</span>'+
            '<span style="font-size:10px;padding:3px 8px;border-radius:6px;background:rgba(74,222,128,.14);color:#86efac;border:1px solid rgba(74,222,128,.3);font-weight:600">智力流</span>'+
          '</div>'+
        '</div>'+
        '<div style="text-align:right;flex-shrink:0">'+
          '<div style="font-size:11px;color:var(--muted2)">进度</div>'+
          '<div style="font-size:22px;font-weight:800;color:var(--accent)">40%</div>'+
          '<div style="font-size:10px;color:var(--muted)">21/50 章</div>'+
        '</div>'+
      '</div>'+
    '</div>'+
    // 统计卡片
    '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:14px">'+
      '<div style="background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:14px;text-align:center">'+
        '<div style="font-size:20px;font-weight:800;color:var(--text)" id="stTotal">—</div>'+
        '<div style="font-size:11px;color:var(--muted);margin-top:3px">总字数</div></div>'+
      '<div style="background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:14px;text-align:center">'+
        '<div style="font-size:20px;font-weight:800;color:var(--text)" id="stAvg">—</div>'+
        '<div style="font-size:11px;color:var(--muted);margin-top:3px">平均字数/章</div></div>'+
      '<div style="background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:14px;text-align:center">'+
        '<div style="font-size:20px;font-weight:800;color:var(--accent)" id="stCur">—</div>'+
        '<div style="font-size:11px;color:var(--muted);margin-top:3px">当前副本</div></div>'+
    '</div>'+
    // 章节列表标题
    '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">'+
      '<div style="font-size:13px;font-weight:700">章节列表</div>'+
      '<a href="/novel/" target="_blank" style="font-size:11px;color:var(--accent);text-decoration:none;font-weight:600">打开完整面板 ↗</a>'+
    '</div>'+
    '<div id="chapterList" style="display:flex;flex-direction:column;gap:8px"></div>'+
    '<div style="margin-top:14px;font-size:10px;color:var(--muted2);text-align:center">上游由 NOVA_NOVEL_UPSTREAM 配置；未配置时此面板显示「未配置」</div>';
  // 拉取章节数据
  novelLoadChapters();
}

async function novelLoadChapters(){
  const listEl = document.getElementById('chapterList');
  if(!listEl) return;
  // 从 dashboard 项目文件树读章节（走 Nova 反代 /novel）
  try{
    const r = await fetch('/novel/api/files/tree');
    const j = await r.json();
    // 结构: {"正文":[{"name":..,"size":..},...], "大纲":[...]}
    const zh = j && j['正文'] || j && j.zhengwen;
    if(zh && Array.isArray(zh)){ renderNovelChapters(zh, listEl); return; }
    // 兼容返回数组
    if(Array.isArray(j)){ renderNovelChapters(j, listEl); return; }
  }catch(e){}
  listEl.innerHTML = '<div style="padding:24px;text-align:center;color:var(--muted);font-size:12px">章节数据加载失败，请确认面板服务已启动</div>';
}

function renderNovelChapters(files, listEl){
  const list = Array.isArray(files)?files:[];
  const md = list.filter(f=>/\.md$/i.test(String(f.name||f)) && /第\d+章/.test(String(f.name||f)))
    .sort((a,b)=>(parseInt(String(a.name||a).match(/第(\d+)章/)?.[1]||0)) - (parseInt(String(b.name||b).match(/第(\d+)章/)?.[1]||0)));
  if(!md.length){ listEl.innerHTML='<div style="padding:20px;text-align:center;color:var(--muted);font-size:12px">暂无重写章节</div>'; return; }
  const items = md.map(f=>{
    const name = String(f.name||f).replace(/\.md$/i,'');
    const path = f.path || ('正文/'+f.name);
    const wc = f.size||0;
    return '<div onclick="openNovelReader(\''+path.replace(/'/g,"\\'")+'\',\''+name.replace(/'/g,"\\'")+'\')" style="display:flex;align-items:center;gap:10px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px;cursor:pointer;transition:background .15s,border-color .15s" onmouseover="this.style.background=\'var(--panel2)\';this.style.borderColor=\'rgba(var(--accentRGB),.5)\'" onmouseout="this.style.background=\'\';this.style.borderColor=\'\'">'+
      '<div style="width:28px;height:28px;border-radius:8px;background:var(--bg2);border:1px solid var(--border);display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--accent);flex-shrink:0">📄</div>'+
      '<div style="flex:1;min-width:0;font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'+esc(name)+'</div>'+
      '<div style="font-size:11px;color:var(--muted);flex-shrink:0">'+Math.round(wc/3)+'字</div>'+
      '<div style="font-size:13px;color:var(--accent);flex-shrink:0;font-weight:700">📖</div>'+
    '</div>';
  }).join('');
  listEl.innerHTML = items;
  // 更新统计
  try{
    const blocks = md;
    const words = blocks.map(b=>Math.round((b.size||0)/3)).reduce((a,b)=>a+b,0);
    const elT=document.getElementById('stTotal'); if(elT&&words)elT.textContent=words.toLocaleString();
    const elA=document.getElementById('stAvg'); if(elA&&blocks.length)elA.textContent=Math.round(words/blocks.length);
  }catch(e){}
}

/* ---- 小说阅读器 ---- */
function openNovelReader(path, name){
  const shield = document.createElement('div');
  shield.id = 'readerShield';
  shield.style.cssText='position:fixed;top:0;left:0;right:0;bottom:0;z-index:9999;background:rgba(5,5,9,.95);overflow-y:auto;';
  shield.innerHTML =
    '<div style="max-width:760px;margin:0 auto;padding:30px 22px 110px;">'+
      '<div style="position:sticky;top:0;z-index:6;display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px;padding:14px 0 12px;background:linear-gradient(rgba(5,5,9,.98),rgba(5,5,9,.9))">'+
        '<div style="font-size:17px;font-weight:800;color:#e9e7f1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">📖 '+esc(name||'阅读')+'</div>'+
        '<button onclick="document.getElementById(\'readerShield\').remove()" style="flex-shrink:0;background:var(--panel);color:var(--accent);border:1px solid var(--border);border-radius:10px;padding:8px 14px;font-size:13px;cursor:pointer;font-weight:600">✕ 关闭</button>'+
      '</div>'+
      '<div id="readerBody" style="font-size:17px;line-height:2;color:#e9e7f1;text-align:justify;overflow-wrap:break-word;word-break:break-word">'+
        '<div style="padding:40px;text-align:center;color:#98a6bb;font-size:13px">加载中…</div>'+
      '</div>'+
    '</div>';
  document.body.appendChild(shield);
  const body = document.getElementById('readerBody');
  fetch('/novel/api/files/read?path='+encodeURIComponent(path))
    .then(r=>r.json())
    .then(j=>{
      if(j && j.content){ body.innerHTML = renderNovelContent(j.content); }
      else if(j && j.error){ body.innerHTML = '<div style="padding:40px;text-align:center;color:#98a6bb;font-size:13px">读取失败：'+esc(j.error)+'</div>'; }
      else { body.innerHTML = '<div style="padding:40px;text-align:center;color:#98a6bb;font-size:13px">未读取到正文</div>'; }
    })
    .catch(()=>{ body.innerHTML = '<div style="padding:40px;text-align:center;color:#98a6bb;font-size:13px">读取失败，请确认面板服务已启动</div>'; });
}

function renderNovelContent(md){
  const lines = String(md||'').split(/\r?\n/);
  let html='', para=[];
  const flush=()=>{ if(para.length){ html+='<p style="margin:0 0 1.15em;text-indent:2em;">'+para.join('')+'</p>'; para=[]; } };
  for(let i=0;i<lines.length;i++){
    const t=lines[i].trim();
    if(!t){ flush(); continue; }
    if(/^#{1,6}\s/.test(t)){
      flush();
      const lvl=t.indexOf(' ');
      const fs={1:23,2:20,3:17,4:16}[lvl]||15;
      html+='<div style="font-size:'+fs+'px;font-weight:800;color:var(--text);margin:30px 0 14px;text-indent:0;letter-spacing:.5px;text-align:left">'+esc(t.replace(/^#+\s*/,''))+'</div>';
    } else {
      para.push(esc(t));
    }
  }
  flush();
  return html || '<div style="color:var(--muted);text-align:center;font-size:13px">（空章节）</div>';
}

/* ---- 远程节点 ---- */
function nodesPageHTML(){
  return pageHead('远程节点')+
    '<div class="setnote">这里显示所有连回 Nova 的分布式 agent 节点（远程机器上跑 agent-node 并注册）。节点在线才能被选中执行任务。</div>'+
    '<div class="sethead"><h3>在线节点</h3><button class="setadd" id="refreshNodesBtn">⟳ 刷新</button></div>'+
    '<div id="nodeCards"></div>'+
    '<div class="setnote" style="margin-top:14px">部署节点：把 agent-node 目录拷到目标机器，配置 .env 的 NOVA_CENTER_URL 指向 Nova /node-ws，启动后自动注册到这里。</div>';
}

async function renderNodesPage(){
  const el=document.getElementById('nodeCards');
  const btn=document.getElementById('refreshNodesBtn');
  btn.onclick=renderNodesPage;
  if(window._nodeAutoTimer)clearInterval(window._nodeAutoTimer);
  window._nodeAutoTimer=setInterval(async()=>{try{await renderNodesPage();}catch{}},8000);
  let list=[];
  try{const r=await api.nodes();list=await r;}catch{}
  if(!list.length){
    el.innerHTML='<div class="empty"><span class="eico">🖥</span>暂无在线节点<br><span style="font-size:12px;color:var(--muted);white-space:normal">在远程机器启动 agent-node 并连回 Nova 后，会出现在这里</span></div>';
    return;
  }
  el.innerHTML=list.map(n=>{
    const agents=(n.models||[]).map(a=>`<span class="mtag agent" style="margin-right:4px">${esc(a.name||a.id)}</span>`).join('')||'<span style="font-size:12px;color:var(--muted)">未上报可用 agent</span>';
    const lat=n.latency!=null?n.latency+'ms':'…';
    return `<div class="mcard">
      <div class="mhead"><span class="mname">${esc(n.name||n.id)}</span>
        <span class="mtag ${n.online?'online':'offline'}">${n.online?'● 在线':'○ 离线'}</span>
        <span class="mtag lat" style="${n.online?'':'display:none'}">${lat}</span>
        <span class="mtag chat" style="margin-left:4px">${esc(n.kind||'agent')}</span></div>
      <div class="mfield"><label>节点 id</label><div style="font-family:ui-monospace,Menlo,monospace;color:var(--text)">${esc(n.id)}</div></div>
      <div class="mfield"><label>可用 agent</label><div>${agents}</div></div>
    </div>`;
  }).join('');
}

/* ================= Agent 管理 ================= */
function agentsPageHTML(){
  return pageHead('Agent')+
    '<div class="setnote">所有可执行任务的 Agent：本地（codex/hermes）与远程节点（分布式 agent）。来源一目了然。</div>'+
    '<div class="sethead"><h3>Agent 列表</h3><button class="setadd" id="addAgentBtn">＋ 新增 Agent</button></div>'+
    '<div id="agentCards"></div>';
}

async function bindAgentsPage(){
  await loadCfg();
  await renderAgentCards();
  document.getElementById('addAgentBtn').onclick=openAddAgentModal;
  // 状态/延迟自动刷新（不清空重渲染，只更新卡片状态区）
  if(window._agentAutoTimer)clearInterval(window._agentAutoTimer);
  window._agentAutoTimer=setInterval(async()=>{try{await renderAgentCards();}catch{}},8000);
}

async function loadCfg(){
  try { state.modelCfg = await api.modelsConfig(); }
  catch { state.modelCfg = state.models.map(m=>({...m,apiKey:'',baseUrl:''})); }
}

async function putModels(list){return (await api.putModels(list)).ok;}
async function refreshModels(){try{const r=await api.models();state.models=await r;renderModelSel();buildSheet();}catch{}}

function agentBadge(m){
  if(m.type==='node') return '<span class="mtag node">远程节点</span>';
  if(m.type==='codex'||m.type==='hermes'||m.type==='nova-kernel') return '<span class="mtag agent">本地</span>';
  return '<span class="mtag chat">自定义</span>';
}

async function renderAgentCards(){
  const agents=state.modelCfg.filter(m=>m.canAgent);
  const el=document.getElementById('agentCards');
  if(!agents.length){el.innerHTML='<div class="empty"><span class="eico">🤖</span>暂无 Agent，点「新增 Agent」添加</div>';return;}
  // 拉取节点实时状态（在线/延迟）
  let nodeMap={};
  try{const nl=await api.nodes();(await nl).forEach(n=>nodeMap[n.id]=n);}catch{}
  const statusCache={};
  const statusHTML=(m)=>{
    const key=m.id;
    if(statusCache[key]!==undefined)return statusCache[key];
    if(m.type==='node'){
      const n=nodeMap[m.nodeId||m.model];
      if(n&&n.online){
        const lat=n.latency!=null?n.latency+'ms':'…';
        statusCache[key]=`<span class="mtag online">● 在线</span><span class="mtag lat">${lat}</span>`;
      }else{
        statusCache[key]=`<span class="mtag offline">○ 离线</span>`;
      }
    }else{
      statusCache[key]=`<span class="mtag localok">● 本地</span>`;
    }
    return statusCache[key];
  };
  el.innerHTML=agents.map(m=>`
    <div class="mcard" data-id="${esc(m.id)}">
      <div class="mhead"><span class="mname">${esc(m.name)}</span>
        ${agentBadge(m)}
        <span style="margin-left:auto;display:flex;gap:4px">${statusHTML(m)}</span>
        <button class="mdel" data-adel="${esc(m.id)}">✕</button></div>
      <div class="mline"><span class="mk">id</span><span class="mv">${esc(m.id)}</span></div>
      <div class="mline"><span class="mk">类型</span><span class="mv">${esc(m.type)}${m.nodeId?' · '+esc(m.nodeId):''}</span></div>
      ${m.model?'<div class="mline"><span class="mk">模型</span><span class="mv">'+esc(m.model)+'</span></div>':''}
      ${m.baseUrl?'<div class="mline"><span class="mk">接口</span><span class="mv">'+esc(m.baseUrl)+'</span></div>':''}
      <button class="savebtn" data-edit="${esc(m.id)}">编辑</button>
    </div>`).join('');
  el.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>openEditAgentModal(b.dataset.edit));
  el.querySelectorAll('[data-adel]').forEach(b=>b.onclick=async()=>{
    const id=b.dataset.adel;
    if(!confirm('删除 Agent「'+id+'」？此操作不可恢复。'))return;
    state.modelCfg=state.modelCfg.filter(x=>x.id!==id);
    await putModels(state.modelCfg);refreshModels();renderAgentCards();
  });
}

function openAddAgentModal(){
  openModal('新增 Agent',
    '<div class="mfield"><label>名称（显示名）</label><input id="amName" placeholder="例如：Claude Agent"></div>'+
    '<div class="mfield"><label>标识 id（小写英文/数字/下划线，唯一）</label><input id="amId" placeholder="例如：claude"></div>'+
    '<div class="mfield"><label>类型</label><select id="amType" class="select"><option value="codex">codex（编码 agent）</option><option value="hermes">hermes（Hermes agent）</option><option value="nova-kernel">nova-kernel（Nova 内核）</option><option value="node">node（远程节点）</option></select></div>'+
    '<div class="mfield"><label>接口地址 baseUrl</label><input id="amBase" placeholder="https://你的openai兼容网关/v1"></div>'+
    '<div class="mfield"><label>模型名 / 节点 id</label><input id="amModel" placeholder="模型名；node 类型填节点 id"></div>'+
    '<div class="mfield"><label>分组</label><input id="amGroup" placeholder="例如：Agent / 节点"></div>',
    '<button class="btn-ghost" id="amCancel">取消</button><button class="btn-primary" id="amSave">添加</button>');
  document.getElementById('amCancel').onclick=closeModal;
  document.getElementById('amSave').onclick=async()=>{
    const id=(document.getElementById('amId').value||'').trim().toLowerCase();
    if(!id||!/^[a-z0-9_]+$/.test(id)||id==='auto'){addErr('id 需为小写英文/数字/下划线，且不能是 auto');return;}
    if(state.modelCfg.find(x=>x.id===id)){addErr('id 已存在：'+id);return;}
    const type=document.getElementById('amType').value;
    const nm={ id, name:(document.getElementById('amName').value||'').trim()||id, type,
      baseUrl:document.getElementById('amBase').value.trim(), model:document.getElementById('amModel').value.trim(),
      group:document.getElementById('amGroup').value.trim()||(type==='node'?'节点':'Agent'),
      canChat:(type!=='node'), canAgent:true };
    if(type==='node')nm.nodeId=nm.model;
    state.modelCfg.push(nm);
    const ok=await putModels(state.modelCfg);
    if(ok){refreshModels();renderAgentCards();closeModal();}
  };
}

function openEditAgentModal(id){
  const m=state.modelCfg.find(x=>x.id===id);if(!m)return;
  openModal('编辑 Agent：'+esc(m.name),
    '<div class="mfield"><label>名称（显示名）</label><input id="emName" value="'+esc(m.name)+'"></div>'+
    '<div class="mfield"><label>接口地址 baseUrl</label><input id="emBase" value="'+esc(m.baseUrl||'')+'" placeholder="https://你的openai兼容网关/v1"></div>'+
    '<div class="mfield"><label>模型名 / 节点 id</label><input id="emModel" value="'+esc(m.model||'')+'"></div>'+
    '<div class="mfield"><label>分组</label><input id="emGroup" value="'+esc(m.group||'')+'"></div>'+
    '<div class="mfield"><label>API Key（留空保持不变）</label><input id="emKey" value="'+esc(m.apiKey||'')+'" placeholder="粘贴新 key"></div>',
    '<button class="btn-ghost" id="emCancel">取消</button><button class="btn-primary" id="emSave">保存</button>');
  document.getElementById('emCancel').onclick=closeModal;
  document.getElementById('emSave').onclick=async()=>{
    const updated={...m,
      name:document.getElementById('emName').value.trim()||m.id,
      baseUrl:document.getElementById('emBase').value.trim(),
      model:document.getElementById('emModel').value.trim(),
      group:document.getElementById('emGroup').value.trim(),
    };
    let key=document.getElementById('emKey').value;
    if(key&&!key.startsWith('••••'))updated.apiKey=key;
    if(m.type==='node')updated.nodeId=updated.model;
    delete updated.envKey; delete updated.envBaseUrl;
    state.modelCfg=state.modelCfg.map(x=>x.id===id?updated:x);
    const ok=await putModels(state.modelCfg);
    if(ok){refreshModels();renderAgentCards();closeModal();}
  };
}

/* ================= 模型管理（纯对话 LLM）================= */
function modelsPageHTML(){
  return pageHead('模型')+
    '<div class="setnote">纯对话模型（LLM）：openai 兼容接口，接网关/供应商把 baseUrl 填成「网关地址+/v1」即可用（如 octopus），只能对话、不能执行任务。</div>'+
    '<div class="sethead"><h3>模型列表</h3><button class="setadd" id="addModelBtn">＋ 新增模型</button></div>'+
    '<div id="modelCards"></div>';
}

async function bindModelsPage(){
  await loadCfg();
  renderModelCards();
  document.getElementById('addModelBtn').onclick=openAddModelModal;
}

async function renderModelCards(){
  const chats=state.modelCfg.filter(m=>!m.canAgent);
  const el=document.getElementById('modelCards');
  if(!chats.length){el.innerHTML='<div class="empty"><span class="eico">🧠</span>暂无对话模型，点「新增模型」添加</div>';return;}
  el.innerHTML=chats.map(m=>`
    <div class="mcard" data-id="${esc(m.id)}">
      <div class="mhead"><span class="mname">${esc(m.name)}</span>
        <span class="mtag chat">${esc(m.group||'对话')}</span>
        <button class="mdel" data-adel="${esc(m.id)}">✕</button></div>
      <div class="mline"><span class="mk">模型</span><span class="mv">${esc(m.model||'')}${m.canImage?' · 🖼 出图':''}</span></div>
      ${m.baseUrl?'<div class="mline"><span class="mk">接口</span><span class="mv">'+esc(m.baseUrl)+'</span></div>':''}
      <button class="savebtn" data-edit="${esc(m.id)}">编辑</button>
    </div>`).join('');
  el.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>openEditModelModal(b.dataset.edit));
  el.querySelectorAll('[data-adel]').forEach(b=>b.onclick=async()=>{
    const id=b.dataset.adel;
    if(!confirm('删除模型「'+id+'」？此操作不可恢复。'))return;
    state.modelCfg=state.modelCfg.filter(x=>x.id!==id);
    await putModels(state.modelCfg);refreshModels();renderModelCards();
  });
}

function openAddModelModal(){
  openModal('新增模型',
    '<div class="mfield"><label>名称（显示名）</label><input id="amName" placeholder="例如：DeepSeek"></div>'+
    '<div class="mfield"><label>标识 id（小写英文/数字/下划线，唯一）</label><input id="amId" placeholder="例如：deepseek"></div>'+
    '<div class="mfield"><label>接口地址 baseUrl</label><input id="amBase" placeholder="https://你的openai兼容网关/v1"></div>'+
    '<div class="mfield"><label>模型名 model</label><input id="amModel" placeholder="gpt-4o / deepseek-chat"></div>'+
    '<div class="mfield"><label>API Key</label><input id="amKey" placeholder="粘贴 key"></div>'+
    '<div class="mfield"><label>分组</label><input id="amGroup" placeholder="例如：云端 / 本地"></div>'+
    '<div class="mfield"><label>支持出图</label><select id="amImage" class="select"><option value="0">否</option><option value="1">是</option></select></div>',
    '<button class="btn-ghost" id="amCancel">取消</button><button class="btn-primary" id="amSave">添加</button>');
  document.getElementById('amCancel').onclick=closeModal;
  document.getElementById('amSave').onclick=async()=>{
    const id=(document.getElementById('amId').value||'').trim().toLowerCase();
    if(!id||!/^[a-z0-9_]+$/.test(id)||id==='auto'){addErr('id 需为小写英文/数字/下划线，且不能是 auto');return;}
    if(state.modelCfg.find(x=>x.id===id)){addErr('id 已存在：'+id);return;}
    const nm={ id, name:(document.getElementById('amName').value||'').trim()||id, type:'openai',
      baseUrl:document.getElementById('amBase').value.trim(), model:document.getElementById('amModel').value.trim(),
      apiKey:document.getElementById('amKey').value.trim(), group:document.getElementById('amGroup').value.trim()||'自定义',
      canChat:true, canAgent:false, canImage:document.getElementById('amImage').value==='1' };
    state.modelCfg.push(nm);
    const ok=await putModels(state.modelCfg);
    if(ok){refreshModels();renderModelCards();closeModal();}
  };
}

function openEditModelModal(id){
  const m=state.modelCfg.find(x=>x.id===id);if(!m)return;
  openModal('编辑模型：'+esc(m.name),
    '<div class="mfield"><label>名称（显示名）</label><input id="emName" value="'+esc(m.name)+'"></div>'+
    '<div class="mfield"><label>接口地址 baseUrl</label><input id="emBase" value="'+esc(m.baseUrl||'')+'"></div>'+
    '<div class="mfield"><label>模型名 model</label><input id="emModel" value="'+esc(m.model||'')+'"></div>'+
    '<div class="mfield"><label>分组</label><input id="emGroup" value="'+esc(m.group||'')+'"></div>'+
    '<div class="mfield"><label>API Key（留空保持不变）</label><input id="emKey" value="'+esc(m.apiKey||'')+'" placeholder="粘贴新 key"></div>',
    '<button class="btn-ghost" id="emCancel">取消</button><button class="btn-primary" id="emSave">保存</button>');
  document.getElementById('emCancel').onclick=closeModal;
  document.getElementById('emSave').onclick=async()=>{
    const updated={...m,
      name:document.getElementById('emName').value.trim()||m.id,
      baseUrl:document.getElementById('emBase').value.trim(),
      model:document.getElementById('emModel').value.trim(),
      group:document.getElementById('emGroup').value.trim(),
    };
    let key=document.getElementById('emKey').value;
    if(key&&!key.startsWith('••••'))updated.apiKey=key;
    delete updated.envKey; delete updated.envBaseUrl;
    state.modelCfg=state.modelCfg.map(x=>x.id===id?updated:x);
    const ok=await putModels(state.modelCfg);
    if(ok){refreshModels();renderModelCards();closeModal();}
  };
}

/* ---- 偏好 ---- */
function themeOpt(t,label,color){
  const cur=document.documentElement.getAttribute('data-theme')||'light';
  return '<div class="theme-opt'+(cur===t?' on':'')+'" data-th="'+t+'"><div class="theme-dot" style="background:'+color+'"></div><div class="theme-nm">'+label+'</div></div>';
}
function brainOpts(){
  const cur=(()=>{try{return localStorage.getItem('nova-brain')||''}catch{return ''}})();
  const list=(state.models||[]).filter(m=>(m.canChat||m.canAgent));
  let o='<option value="">自动（默认 deepseek）</option>';
  list.forEach(m=>{ o+='<option value="'+escAttr(m.id)+'"'+(m.id===cur?' selected':'')+'>'+escAttr(m.name+' · '+m.group)+'</option>'; });
  return o;
}
function prefsPageHTML(){
  return pageHead('偏好')+
    '<div class="card"><div class="row"><div><div class="lbl">任务完成通知</div><div class="sub">后台任务结束时提示</div></div><button class="switch'+(state.notifSwitch?' on':'')+'" id="swNotif"></button></div>'+
    '<div class="row"><div><div class="lbl">自动换行</div><div class="sub">长回复自动适应屏幕</div></div><button class="switch on" id="swWrap"></button></div></div>'+
    '<div class="card"><div class="lbl">主题</div><div class="sub">选择界面配色方案</div><div class="theme-row">'+
      themeOpt('light','浅色（默认）','linear-gradient(135deg,#ffffff,#eef2f8)')+
      themeOpt('dark-blue','深蓝','linear-gradient(135deg,#5b8cff,#7bd8a6)')+
    '</div></div>'+
    '<div class="card"><div class="lbl">编排大脑模型</div><div class="sub">🧠 编排模式拆解/派发/汇总用的模型</div>'+
      '<select id="brainSel" style="width:100%;background:var(--bg2);border:1px solid var(--border);border-radius:8px;padding:9px 10px;color:var(--text);font-size:13px;margin-top:8px">'+brainOpts()+'</select>'+
      '<div class="sub" style="margin-top:6px;opacity:.7">留空则自动适配（当前默认 deepseek）</div></div>'+
    '<div class="card"><div class="lbl">重启工作台</div><div class="sub">改完配置后生效用；重启中页面会短暂断连，2 秒左右自动恢复</div>'+
      '<button id="btnRestartShell" style="margin-top:10px;padding:9px 18px;border-radius:10px;border:1px solid var(--danger);background:transparent;color:var(--danger);font-size:13px;font-weight:600;cursor:pointer">⟳ 重启工作台</button>'+
      '<div class="sub" id="restartHint" style="margin-top:8px;opacity:0;transition:.3s">✓ 已触发重启，等待服务回来…</div></div>';
}

function bindPrefsPage(){
  document.getElementById('swNotif').onclick=()=>{state.notifSwitch=!state.notifSwitch;document.getElementById('swNotif').classList.toggle('on',state.notifSwitch);if(state.notifSwitch&&('Notification' in window)&&Notification.permission!=='granted')Notification.requestPermission();};
  document.getElementById('swWrap').onclick=()=>{document.getElementById('swWrap').classList.toggle('on');};
  const rbtn=document.getElementById('btnRestartShell');
  if(rbtn)rbtn.onclick=async()=>{
    if(rbtn._busy)return;rbtn._busy=true;rbtn.textContent='重启中…';
    try{await api.restartShell();}catch{}
    const h=document.getElementById('restartHint');if(h)h.style.opacity='1';
    // 轮询服务回来
    const t0=Date.now();
    const tick=()=>{
      fetch('/api/models').then(r=>{if(r.ok){location.reload();return;}}).catch(()=>{});
      if(Date.now()-t0<30000)setTimeout(tick,1500);
    };
    setTimeout(tick,3000);
  };
  document.querySelectorAll('.theme-opt').forEach(o=>o.onclick=()=>{
    const t=o.dataset.th;
    document.documentElement.setAttribute('data-theme',t);
    try{ localStorage.setItem('nova-theme',t); }catch{}
    document.querySelectorAll('.theme-opt').forEach(x=>x.classList.toggle('on',x===o));
  });
  const bs=document.getElementById('brainSel');
  if(bs){const cur=(()=>{try{return localStorage.getItem('nova-brain')||''}catch{return ''}})();bs.value=cur;bs.onchange=()=>{try{localStorage.setItem('nova-brain',bs.value==='自动（默认 deepseek）'?'':bs.value)}catch{}};}
}

/* ---- 审批 ---- */
const APPR_MODES = [
  { id:'all',    name:'全部都要审批', desc:'每次工具调用（读文件 / 写文件 / 命令）都弹窗确认' },
  { id:'danger', name:'仅危险操作',   desc:'命中危险关键词时弹窗确认，其余直接放行（推荐）' },
  { id:'none',   name:'默认通过',     desc:'不拦截，agent 直接执行所有操作' },
];
function apprMode(){
  const c = state.apprCfg || {};
  if (['all','danger','none'].includes(c.mode)) return c.mode;
  return c.enabled ? (c.requireConfirm === false ? 'none' : 'danger') : 'none';
}
function apprPageHTML(){
  const mode = apprMode();
  return pageHead('审批')+
    '<div class="card">'+
    '<div class="sub" style="margin-bottom:8px">agent 执行工具前的确认策略（对 Nova 内核与 codex 命令生效）</div>'+
    APPR_MODES.map(m=>
      '<div class="apprmode'+(mode===m.id?' on':'')+'" data-mode="'+m.id+'">'+
      '<span class="apm-dot"></span><div style="flex:1"><div class="lbl">'+m.name+'</div><div class="sub">'+m.desc+'</div></div>'+
      '</div>').join('')+
    '<div class="mfield" id="apprKwWrap"><label>危险关键词（正则，每行一个，「仅危险操作」模式使用）</label><textarea id="apprKw" rows="4" style="width:100%;background:var(--bg2);border:1px solid var(--border);border-radius:8px;padding:8px;color:var(--text);font-size:12px;font-family:ui-monospace,Menlo,monospace">'+esc((state.apprCfg.dangerousKeywords||[]).join('\n'))+'</textarea></div>'+
    '<button class="savebtn" id="saveAppr">保存审批配置</button><div class="savemsg" id="apprMsg">✓ 已保存</div></div>'+
    // 已记住的授权：/api/approval-grants 后端一直有，但前端从来没入口——
    // 用户点了「永久允许」之后再也看不到、也删不掉。这里补上。
    '<div class="card" style="margin-top:12px">'+
    '<div class="sub" style="margin-bottom:8px">已记住的授权（「本会话允许 / 永久允许」落盘后重启仍生效）</div>'+
    '<div id="grantList" class="sub"><span style="color:var(--muted2)">读取中…</span></div>'+
    '</div>';
}

async function bindApprPage(){
  try{state.apprCfg=await api.approvals();}catch{}
  els.settingsPage.innerHTML=apprPageHTML();
  const modeSel=()=>document.querySelector('#viewSettings .apprmode.on')?.dataset.mode||'danger';
  document.querySelectorAll('#viewSettings .apprmode').forEach(el=>{
    el.onclick=()=>{
      document.querySelectorAll('#viewSettings .apprmode').forEach(x=>x.classList.remove('on'));
      el.classList.add('on');
      const kw=document.getElementById('apprKwWrap');
      if(kw)kw.style.display=el.dataset.mode==='danger'?'':'none';
    };
  });
  const kwWrap=document.getElementById('apprKwWrap');
  if(kwWrap)kwWrap.style.display=apprMode()==='danger'?'':'none';
  document.getElementById('saveAppr').onclick=async()=>{
    state.apprCfg.mode=modeSel();
    state.apprCfg.dangerousKeywords=document.getElementById('apprKw').value.split('\n').map(s=>s.trim()).filter(Boolean);
    const r=await api.putApprovals({mode:state.apprCfg.mode,dangerousKeywords:state.apprCfg.dangerousKeywords});
    if(r.ok){document.getElementById('apprMsg').style.display='block';setTimeout(()=>document.getElementById('apprMsg').style.display='none',2000)}
  };
  await renderGrants();
}

async function renderGrants(){
  const box=document.getElementById('grantList');
  if(!box)return;
  try{
    const g=await api.approvalGrants();
    const always=Array.isArray(g&&g.always)?g.always:[];
    const sessions=Object.entries((g&&g.sessions)||{});
    if(!always.length&&!sessions.length){
      box.innerHTML='<span style="color:var(--muted2)">暂无。点审批弹窗里的「永久允许」后会记在这里。</span>';
      return;
    }
    const rows=[];
    if(always.length){
      rows.push('<div style="margin-bottom:6px"><b>永久授权</b>（'+always.length+'）</div>');
      rows.push(always.map(k=>'<div class="gitem"><code>'+esc(String(k))+'</code></div>').join(''));
    }
    if(sessions.length){
      rows.push('<div style="margin:8px 0 6px"><b>按会话</b>（'+sessions.length+' 个会话）</div>');
      rows.push(sessions.map(([cid,list])=>'<div class="gitem"><code>'+esc(String(cid))+'</code> · '+((list||[]).length)+' 条</div>').join(''));
    }
    box.innerHTML=rows.join('')+'<button class="savebtn" id="grantClear" style="margin-top:10px">清除全部授权</button>';
    const btn=document.getElementById('grantClear');
    if(btn)btn.onclick=async()=>{
      if(!confirm('清除所有已记住的授权？之后危险操作会重新按当前策略询问。'))return;
      try{ await api.clearApprovalGrants(); await renderGrants(); }
      catch(e){ box.innerHTML='<span style="color:var(--danger)">清除失败：'+esc(String((e&&e.message)||e))+'</span>'; }
    };
  }catch(e){
    box.innerHTML='<span style="color:var(--danger)">读取失败：'+esc(String((e&&e.message)||e))+'</span>';
  }
}

/* ---- 人设与用户画像（SOUL.md / USER.md）----
 * 这两个文件此前只能手动去 ~/.nova/ 里找——功能是有的，但没人知道。
 * 读完整内容（要编辑）、保存时体积限制 + .bak 备份 + 原子写。 */
function identityPageHTML(){
  return pageHead('人设与记忆')+
    '<div class="card">'+
    '<div class="sub" style="margin-bottom:10px">这两个文件每轮对话都会带上：'+
    '<b>SOUL.md</b> 决定它怎么说话、什么不做（由你来写）；<b>USER.md</b> 记录关于你的长期偏好（你和 agent 都能往里加）。'+
    '项目内 <code>.nova/</code> 覆盖全局 <code>~/.nova/</code>——换项目可以换人格。</div>'+
    '<div class="mfield"><label>保存到</label><select id="idScope">'+
    '<option value="workspace">当前项目（.nova/，随项目走）</option>'+
    '<option value="global">全局（~/.nova/，所有项目生效）</option></select></div>'+
    '<div class="mfield"><label>SOUL.md —— 它是谁</label><textarea id="idSoul" rows="8" '+
    'style="width:100%;background:var(--bg2);border:1px solid var(--border);border-radius:8px;padding:8px;color:var(--text);font-size:12px;font-family:ui-monospace,Menlo,monospace" '+
    'placeholder="例：&#10;说话直接，不要客套。&#10;不确定就说不确定，不要编。&#10;删东西、发消息这类不可逆操作，先问我。"></textarea></div>'+
    '<div class="mfield"><label>USER.md —— 我是谁</label><textarea id="idUser" rows="8" '+
    'style="width:100%;background:var(--bg2);border:1px solid var(--border);border-radius:8px;padding:8px;color:var(--text);font-size:12px;font-family:ui-monospace,Menlo,monospace" '+
    'placeholder="例：&#10;提交信息用中文。&#10;不要动 vendor/。&#10;回答先给结论再给理由。"></textarea></div>'+
    '<button class="savebtn" id="idSave">保存</button><div class="savemsg" id="idMsg">✓ 已保存</div>'+
    '<div class="sub" id="idPaths" style="margin-top:12px;color:var(--muted2);font-size:12px;line-height:1.7"></div>'+
    '</div>';
}

async function bindIdentityPage(){
  let data=null;
  try{ data=await api.identity(); }catch(e){ addErr('读取失败：'+((e&&e.message)||e)); }
  els.settingsPage.innerHTML=identityPageHTML();
  const soul=document.getElementById('idSoul');
  const user=document.getElementById('idUser');
  const scope=document.getElementById('idScope');
  const paths=document.getElementById('idPaths');
  if(data&&data.content){
    soul.value=data.content.soul||'';
    user.value=data.content.user||'';
    scope.value=data.content.soulScope||'workspace';
    const p=data.paths||{};
    const line=(k,label)=>{
      const e=(p[k]||{});
      const ws=e.workspaceExists?'项目内（生效中）':(e.globalExists?'全局回落':'尚未创建');
      return label+'：<code>'+esc(e.workspace||'')+'</code> · '+ws;
    };
    paths.innerHTML=line('soul','SOUL')+'<br>'+line('user','USER');
  }
  document.getElementById('idSave').onclick=async()=>{
    const btn=document.getElementById('idSave');
    btn.disabled=true;
    try{
      const r=await api.saveIdentity({scope:scope.value, soul:soul.value, user:user.value});
      if(r&&r.ok){
        const m=document.getElementById('idMsg');
        m.style.display='block';setTimeout(()=>{m.style.display='none';},2000);
        await bindIdentityPage();
      }else{
        addErr((r&&r.error)||'保存失败');
      }
    }catch(e){ addErr('保存失败：'+((e&&e.message)||e)); }
    finally{ const b2=document.getElementById('idSave'); if(b2)b2.disabled=false; }
  };
}

/* ---- 快照与回滚 ----
 * agent 第一次要改工作区时会自动打点；此前只能靠 agent 调工具，界面上看不到。
 * 回滚是破坏性操作：先预览（不写盘），再确认。 */
function snapshotsPageHTML(items){
  const rows = (items && items.length) ? items.map(it=>{
    const kb = (Number(it.bytes)||0)/1024;
    return '<div class="gitem" data-id="'+esc(it.id)+'">'+
      '<div><b>'+esc(it.label||'（无标签）')+'</b> <span style="color:var(--muted2);font-size:11px">'+esc(it.id)+'</span></div>'+
      '<div style="color:var(--muted2);font-size:12px">'+it.files+' 个文件 · '+kb.toFixed(0)+'KB · '+esc(fmtTime(it.created))+
      (it.truncated?' · <span style="color:var(--warn)">已截断</span>':'')+'</div>'+
      '<div style="margin-top:6px;display:flex;gap:8px">'+
      '<button class="savebtn" data-prev="'+esc(it.id)+'" style="flex:0 0 auto;padding:6px 14px">预览</button>'+
      '<button class="savebtn" data-apply="'+esc(it.id)+'" style="flex:0 0 auto;padding:6px 14px;background:var(--bg2);color:var(--danger)">回滚</button>'+
      '</div></div>';
  }).join('') : '<div class="sub" style="color:var(--muted2)">还没有快照。让 agent 改一次文件就会自动创建。</div>';
  return pageHead('快照')+
    '<div class="card">'+
    '<div class="sub" style="margin-bottom:10px">每次改动前自动打点，落在 <code>.nova/checkpoints/</code>（内容去重、跳过 .git/node_modules）。'+
    '<b>回滚前先点预览</b>——预览不写任何文件。</div>'+
    rows+
    '<div id="ckptMsg" class="sub" style="margin-top:12px;color:var(--muted);font-size:12px;line-height:1.7"></div>'+
    '</div>';
}

async function bindSnapshotsPage(){
  let items=[];
  try{
    const r=await api.checkpoints();
    items=(r&&r.checkpoints)||[];
  }catch(e){ addErr('快照列表读取失败：'+((e&&e.message)||e)); }
  els.settingsPage.innerHTML=snapshotsPageHTML(items);
  const msg=document.getElementById('ckptMsg');

  document.querySelectorAll('[data-prev]').forEach(b=>b.onclick=async()=>{
    msg.textContent='预览中…';
    try{
      const p=await api.previewCheckpoint({id:b.dataset.prev});
      const parts=['快照 '+esc(p.checkpoint)+'：会还原 '+p.toRestore.length+' 个，删除 '+p.toDelete.length+' 个，'+p.unchanged+' 个本来就一致。'];
      if(p.truncated) parts.push('注意：打点时被上限截断过，只覆盖了一部分文件。');
      if(p.missingBlob&&p.missingBlob.length) parts.push('缺内容（无法还原）：'+p.missingBlob.slice(0,5).map(esc).join('、'));
      if(p.toRestore.length) parts.push('待还原：'+p.toRestore.slice(0,8).map(esc).join('、')+(p.toRestore.length>8?' …':''));
      msg.innerHTML=parts.join('<br>');
    }catch(e){ msg.textContent='预览失败：'+((e&&e.message)||e); }
  });

  document.querySelectorAll('[data-apply]').forEach(b=>b.onclick=async()=>{
    const id=b.dataset.apply;
    if(!confirm('真的回滚到 '+id+' ？\n\n当前这些文件的改动会被覆盖。')) return;
    msg.textContent='回滚中…';
    try{
      const r=await api.restoreCheckpoint({id, dryRun:false});
      if(r&&r.ok){
        msg.textContent='已回滚：写入 '+r.restored+' 个文件，删除 '+r.deleted+' 个。';
      }else{
        msg.textContent='回滚有错误：'+(((r&&r.errors)||[]).slice(0,3).join('；')||'未知');
      }
    }catch(e){ msg.textContent='回滚失败：'+((e&&e.message)||e); }
  });
}

/* ---- 快捷指令 ---- */
function skillsPageHTML(){
  return pageHead('快捷指令')+
    '<div class="setnote">聊天框输入「/」触发技能（含 Hermes 原生技能 + 通用指令）</div>'+
    '<div id="skillMgr"></div>'+
    '<button class="savebtn" id="addSkill" style="margin-top:8px">＋ 新增指令</button>'+
    '<div class="savemsg" id="skillMsg">✓ 已保存</div>';
}

function bindSkillsPage(){
  renderSkillMgr();
  document.getElementById('addSkill').onclick=()=>{const s={id:'sk'+Date.now(),name:'新指令',desc:'',prompt:''};state.skills.push(s);saveSkills();};
}

/* ---- 定时任务 ---- */
function cronPageHTML(){
  return pageHead('定时任务')+
    '<div class="setnote">设置 cron 计划，到点自动把任务提交到后台执行。结果可在「任务中心」查看。</div>'+
    '<div class="sethead"><h3>定时任务</h3><button class="setadd" id="addCronBtn">＋ 添加</button></div>'+
    '<div id="cronList"></div>';
}

async function renderCronCards(){
  try{const r=await api.schedule();state.schedules=await r;}catch{state.schedules=[];}
  const el=document.getElementById('cronList');
  if(!state.schedules.length){el.innerHTML='<div class="empty"><span class="eico">⏰</span>暂无定时任务，点「添加」新建一个</div>';return;}
  el.innerHTML=state.schedules.map(s=>{
    const m=(state.models.find(mm=>mm.id===s.model)||{name:s.model}).name;
    const next=s.nextRun?fmtTime(s.nextRun):'—';
    const last=s.lastRun?fmtTime(s.lastRun):'从未';
    return `<div class="mcard">
      <div class="mhead"><span class="mname">${esc(s.name)}</span>
        <span class="mtag chat">${esc(m)}</span>
        <button class="switch ${s.enabled?'on':''}" data-sw="${s.id}" style="margin-left:auto"></button></div>
      <div class="cronbox"><span class="cron-expr">${esc(s.cron)}</span><span class="${s.enabled?'cron-on':'cron-off'}">${s.enabled?'已启用':'已停用'}</span></div>
      <div class="mfield"><label>任务内容</label><div class="cron-prompt">${esc(s.prompt)}</div></div>
      <div class="cron-meta">下次 ${next} · 上次 ${last}</div>
      <button class="cron-del" data-cdel="${s.id}">✕ 删除</button>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-sw]').forEach(b=>b.onclick=async()=>{
    const cur=state.schedules.find(x=>x.id===b.dataset.sw);if(!cur)return;
    await api.putSchedule(b.dataset.sw,{enabled:!cur.enabled});renderCronCards();
  });
  el.querySelectorAll('[data-cdel]').forEach(b=>b.onclick=async()=>{
    if(!confirm('删除该定时任务？'))return;
    await api.delSchedule(b.dataset.cdel);renderCronCards();
  });
}

function openAddCronModal(){
  const models=state.models.filter(m=>m.canAgent||m.canChat);
  if(!models.length){addErr('没有可用模型');return;}
  const opts=models.map(m=>`<option value="${m.id}">${esc(m.name)}${m.canAgent?'（可执行）':''}</option>`).join('');
  const presets=`<option value="*/1 * * * *">每分钟</option><option value="0 * * * *">每小时</option>
    <option value="0 8 * * *">每天 08:00</option><option value="0 12 * * *">每天 12:00</option>
    <option value="0 18 * * *">每天 18:00</option><option value="0 9 * * 1">每周一 09:00</option>
    <option value="0 10 * * 0">每周日 10:00</option>`;
  openModal('⏰ 新建定时任务',
    '<div class="mfield"><label>名称</label><input id="cnName" placeholder="例如：每日早报"></div>'+
    '<div class="mfield"><label>模型</label><select id="cnModel">'+opts+'</select></div>'+
    '<div class="mfield"><label>执行计划（cron · 分 时 日 月 周，0=周日）</label><select id="cnPreset">'+presets+'</select>'+
    '<input id="cnCron" style="margin-top:6px" value="0 8 * * *" placeholder="cron 表达式"></div>'+
    '<div class="mfield"><label>任务内容</label><textarea id="cnPrompt" rows="3" placeholder="到点发给 agent 执行的内容"></textarea></div>'+
    '<div class="setnote" style="margin-bottom:0">cron 5 字段：分 时 日 月 周。* 任意，/ 步进（如 */5 = 每 5 分钟），- 范围。</div>',
    '<button class="btn-ghost" id="cnCancel">取消</button><button class="btn-primary" id="cnSave">保存任务</button>');
  document.getElementById('cnCancel').onclick=closeModal;
  document.getElementById('cnPreset').onchange=e=>{document.getElementById('cnCron').value=e.target.value};
  document.getElementById('cnSave').onclick=async()=>{
    const cron=document.getElementById('cnCron').value.trim();
    const prompt=document.getElementById('cnPrompt').value.trim();
    if(!cron||!prompt){addErr('cron 和任务内容必填');return;}
    const r=await api.newSchedule({
      name:(document.getElementById('cnName').value.trim()||'定时任务'),
      model:document.getElementById('cnModel').value, prompt, cron,
    });
    if(r.error){addErr('创建失败：'+r.error);return;}
    closeModal();renderCronCards();
  };
}

function bindCronPage(){renderCronCards();document.getElementById('addCronBtn').onclick=openAddCronModal;}

/* ================= LLM 网关看板 ---------- */
function gatewayPageHTML(){
  return pageHead('LLM 网关')+
    '<div class="setnote">Nova 可作为一个 OpenAI / Anthropic 兼容 LLM 网关，供 Hermes、codex 等外部 agent 连入，自动享受多渠道负载均衡 + 容灾 + 用量统计。下方维护各对话模型的渠道（增删改 / 费率 / 连通性测试）。</div>'+
    '<div class="sethead"><h3>🔑 网关令牌与端点</h3></div><div id="gwTokenInfo"></div>'+
    '<div class="sethead"><h3>🛠 模型与渠道</h3><button class="setadd" id="gwAddBtn">＋ 新增模型</button></div><div id="gwModelList"></div>'+
    '<div class="sethead"><h3>📊 用量统计</h3></div><div id="gwStats"><div class="card"><div style="padding:14px;color:var(--muted2)">加载中…</div></div></div>'+
    '<div class="sethead"><h3>渠道可用性</h3></div><div id="gwChannels"></div>'+
    '<div class="sethead"><h3>用量分布</h3></div><div id="gwModels"></div>'+
    '<div class="sethead"><h3>最近调用</h3></div><div id="gwRecent"></div>';
}
function fmtNum(n){return Number(n||0).toLocaleString('zh-CN');}
function fmtCost(c){return '¥'+(Number(c||0).toFixed(4));}
function dtStr(ts){const d=new Date(Number(ts));const p=n=>('0'+n).slice(-2);return `${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;}

/* ---- 网关令牌信息 ---- */
async function renderGwTokenInfo(){
  const T=document.getElementById('gwTokenInfo'); if(!T)return;
  let cfg=null;
  try{ cfg=await api.gatewayConfig(); }catch(e){ T.innerHTML='<div class="card" style="padding:12px;color:var(--danger)">读取网关信息失败</div>'; return; }
  const host=(location.host||'');
  const openai=`${location.protocol}//${host}/v1/chat/completions`;
  const anthropic=`${location.protocol}//${host}/v1/messages`;
  T.innerHTML='<div class="card" style="padding:12px 14px">'+
    '<div style="font-size:13px;color:var(--text);margin-bottom:6px"><b>OpenAI：</b><code style="background:var(--bg2);padding:1px 6px;border-radius:4px">'+openai+'</code></div>'+
    '<div style="font-size:13px;color:var(--text);margin-bottom:6px"><b>Anthropic：</b><code style="background:var(--bg2);padding:1px 6px;border-radius:4px">'+anthropic+'</code></div>'+
    '<div style="font-size:13px;color:var(--text);margin-bottom:4px"><b>鉴权令牌：</b>'+(cfg.tokenSet?'已设置（Bearer 方式）':'<span style="color:var(--warn)">未设置，用网页登录令牌</span>')+'</div>'+
    '<div style="font-size:12px;color:var(--muted)">令牌存 ~/.hermes/.env 的 GATEWAY_TOKEN。</div>'+'</div>';
}

/* ---- 网关模型列表（mcard，复用模型页样式） ---- */
let gwCache=[]; // 当前网关模型配置缓存

async function renderGwList(){
  const E=document.getElementById('gwModelList'); if(!E)return;
  let cfg=null,err=null;
  try{ cfg=await api.gatewayConfig(); }catch(e){ err=String(e.message||e); }
  if(err||!cfg){ E.innerHTML='<div class="card" style="padding:12px;color:var(--danger)">读取失败：'+(err||'')+'</div>'; return; }
  gwCache=cfg.models||[];
  // 网关“模型与渠道”只维护真正的对话大模型(type=openai)；agent(codex/hermes)与节点(node)不在此维护
  const llmOnly=(cfg.models||[]).filter(m=>(m.type||'openai')==='openai');
  const agents=(cfg.models||[]).filter(m=>(m.type||'openai')!=='openai');
  if(!llmOnly.length){ E.innerHTML='<div class="empty"><span class="eico">🧠</span>暂无对话大模型，点「＋ 新增模型」添加</div>'+(agents.length?'<div class="setnote" style="margin-top:10px">已为你隐藏 '+agents.length+' 个 Agent/节点通道（Hermes、Codex 等），它们请在『Agent / 远程节点』页管理。</div>':''); return; }
  E.innerHTML=llmOnly.map(m=>{
    const ch=m.channels||[];
    const intf=m.baseUrl||(ch[0]&&ch[0].baseUrl)||'—';
    const tails=ch.map(c=>c.apiKeyTail).filter(Boolean);
    const keys=tails.length?(' · key '+tails.join(' / ')):'';
    return '<div class="mcard" data-id="'+esc(m.id)+'">'+
      '<div class="mhead"><span class="mname">'+esc(m.name)+'</span>'+
        '<span class="mtag chat">'+(m.canChat?'对话':'')+' · '+ch.length+' 个 key</span>'+
        '<button class="mdel" data-gdel="'+esc(m.id)+'">✕</button></div>'+
      '<div class="mline"><span class="mk">接口</span><span class="mv" style="word-break:break-all">'+esc(intf)+keys+'</span></div>'+
      '<div style="display:flex;gap:8px;margin-top:8px">'+
        '<button class="savebtn" data-gedit="'+esc(m.id)+'" style="flex:1">编辑渠道</button>'+
        '<button class="savebtn" data-gdel2="'+esc(m.id)+'" style="flex:1;background:var(--bg2);color:var(--muted)">删除</button>'+
      '</div>'+
    '</div>';
  }).join('');
  E.querySelectorAll('[data-gedit]').forEach(b=>b.onclick=()=>openGwEditModal(b.dataset.gedit));
  E.querySelectorAll('[data-gdel], [data-gdel2]').forEach(b=>b.onclick=()=>gwDeleteModel(b.dataset.gdel||b.dataset.gdel2));
}
function shortUrl(u){ u=String(u||'').replace(/^https?:\/\//,''); return u.length>34?u.slice(0,34)+'…':u; }

/* ---- 新增模型弹窗 ---- */
function openGwAddModal(){
  editCtx={ id:'', name:'', baseUrl:'', model:'', chans:[{ baseUrl:'', model:'', apiKeyTail:'', apiKey:'', costPerM:0, costPerMOut:0 }] };
  openModal('新增网关模型',
    '<div class="mfield"><label>名称（显示名）</label><input id="gmName" placeholder="例如：DeepSeek"></div>'+
    '<div class="mfield"><label>标识 id（小写英文/数字/下划线，唯一）</label><input id="gmId" placeholder="例如：deepseek"></div>'+
    '<div class="mfield"><label>接口地址 baseUrl（所有 key 共享）</label><input id="geBase" placeholder="https://你的openai兼容接口/v1"></div>'+
    '<div class="mfield"><label>模型名 model（所有 key 共享）</label><input id="geModel" placeholder="例如 gpt-4o / deepseek-chat"></div>'+
    '<div class="mfield"><label>API Key 渠道（挂多个 key = 自动容灾）</label><div id="geChans"></div>'+
    '<button class="setadd" id="geAddChan" style="margin-top:6px">＋ 添加 key 渠道</button></div>',
    '<button class="btn-ghost" id="gmCancel">取消</button><button class="btn-primary" id="gmSave">添加</button>');
  document.getElementById('gmCancel').onclick=closeModal;
  renderGwEditChans();
  document.getElementById('geAddChan').onclick=()=>{ editCtx.chans.push({baseUrl:'',model:'',apiKeyTail:'',apiKey:'',costPerM:0,costPerMOut:0}); renderGwEditChans(); };
  document.getElementById('gmSave').onclick=async()=>{
    const id=(document.getElementById('gmId').value||'').trim().toLowerCase();
    if(!id||!/^[a-z0-9_]+$/.test(id)||id==='auto'){ addErr('id 需为小写英文/数字/下划线，且不能是 auto'); return; }
    if(gwCache.find(x=>x.id===id)){ addErr('id 已存在：'+id); return; }
    collectEditChans();
    if(!editCtx.baseUrl){ addErr('请填接口地址 baseUrl'); return; }
    const chans=editCtx.chans.filter(c=>c.apiKey||c.baseUrl);
    if(!chans.length){ addErr('至少填一个 API Key'); return; }
    const name=(document.getElementById('gmName').value||'').trim()||id;
    const models=gwCache.map(m=>({id:m.id,name:m.name,baseUrl:m.baseUrl||'',model:m.model||'',channels:(m.channels||[]).map(c=>({baseUrl:c.baseUrl||'',apiKey:'',apiKeyTail:c.apiKeyTail||'',model:c.model||'',costPerM:c.costPerM||0,costPerMOut:c.costPerMOut||0}))}));
    models.push({id,name,baseUrl:editCtx.baseUrl,model:editCtx.model,channels:chans});
    const r=await api.saveGatewayConfig(models);
    if(r.ok){ closeModal(); renderGwList(); } else { alert('保存失败：'+(r.error||'未知')); }
  };
}


/* ---- 删除模型 ---- */
async function gwDeleteModel(id){
  const m=gwCache.find(x=>x.id===id); if(!m)return;
  if(!confirm('删除模型「'+m.name+'」的全部渠道？此操作不可恢复。'))return;
  const models=gwCache.filter(x=>x.id!==id).map(m=>({id:m.id,name:m.name,channels:(m.channels||[]).map(c=>({baseUrl:c.baseUrl,apiKey:'',apiKeyTail:c.apiKeyTail,model:c.model,costPerM:c.costPerM,costPerMOut:c.costPerMOut}))}));
  const r=await api.saveGatewayConfig(models);
  if(r.ok){ renderGwList(); } else { alert('删除失败：'+(r.error||'未知')); }
}

/* ---- 编辑模型弹窗（含多渠道/费率/测试/加删渠道） ---- */
let editCtx=null; // {id,name,chans:[]}

function openGwEditModal(id){
  const m=gwCache.find(x=>x.id===id); if(!m)return;
  editCtx={ id:m.id, name:m.name, baseUrl:m.baseUrl||'', model:m.model||'', chans:(m.channels||[]).map(c=>({ baseUrl:c.baseUrl||'', model:c.model||'', apiKeyTail:c.apiKeyTail||'', apiKey:'', costPerM:c.costPerM||0, costPerMOut:c.costPerMOut||0 })) };
  openModal('编辑模型：'+esc(m.name),
    '<div class="mfield"><label>名称</label><input id="geName" value="'+esc(m.name)+'"></div>'+
    '<div class="mfield"><label>接口地址 baseUrl（所有渠道共享）</label><input id="geBase" value="'+escAttr(editCtx.baseUrl)+'" placeholder="https://你的openai兼容接口/v1"></div>'+
    '<div class="mfield"><label>模型名 model（所有渠道共享）</label><input id="geModel" value="'+escAttr(editCtx.model)+'" placeholder="model 名"></div>'+
    '<div class="mfield"><label>API Key 渠道（同一个接口挂多个 key = 自动容灾，只需填 key）</label><div id="geChans"></div>'+
    '<button class="setadd" id="geAddChan" style="margin-top:6px">＋ 添加 key 渠道</button></div>',
    '<button class="btn-ghost" id="geCancel">取消</button><button class="btn-primary" id="geSave">保存</button>');
  document.getElementById('geCancel').onclick=closeModal;
  document.getElementById('geAddChan').onclick=()=>{ editCtx.chans.push({baseUrl:'',model:'',apiKeyTail:'',apiKey:'',costPerM:0,costPerMOut:0}); renderGwEditChans(); };
  document.getElementById('geSave').onclick=saveGwEdit;
  renderGwEditChans();
}

function collectEditChans(){
  editCtx.baseUrl=(document.getElementById('geBase')?document.getElementById('geBase').value:'')||editCtx.baseUrl;
  editCtx.model=(document.getElementById('geModel')?document.getElementById('geModel').value:'')||editCtx.model;
  for(let i=0;i<editCtx.chans.length;i++){
    const k=document.getElementById('ge_'+i+'_key'); if(!k)break;
    editCtx.chans[i].apiKey=k.value.trim();
    editCtx.chans[i].costPerM=+document.getElementById('ge_'+i+'_cm').value||0;
    editCtx.chans[i].costPerMOut=+document.getElementById('ge_'+i+'_co').value||0;
    const ob=document.getElementById('ge_'+i+'_ob'); const om=document.getElementById('ge_'+i+'_om');
    editCtx.chans[i].baseUrl=ob?ob.value.trim():editCtx.chans[i].baseUrl;
    editCtx.chans[i].model=om?om.value.trim():editCtx.chans[i].model;
  }
}
function renderGwEditChans(){
  const C=document.getElementById('geChans'); if(!C)return;
  C.innerHTML=(editCtx.chans.length? editCtx.chans.map((c,i)=>{
    return '<div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;margin-bottom:8px;background:var(--bg2)">'+
      '<div style="display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap">'+
        '<label style="font-size:11px;color:var(--muted);flex:1.4;min-width:160px;display:flex;flex-direction:column">API Key <span style="font-weight:400;color:var(--muted)">'+(c.apiKeyTail?'（尾号 '+c.apiKeyTail+'，留空不变）':'（新 key）')+'</span><input id="ge_'+i+'_key" value="'+escAttr(c.apiKey)+'" placeholder="粘贴 key" style="margin-top:3px"></label>'+
        '<label style="font-size:11px;color:var(--muted);width:70px;display:flex;flex-direction:column">费M_in<input id="ge_'+i+'_cm" type="number" step="0.1" value="'+c.costPerM+'"></label>'+
        '<label style="font-size:11px;color:var(--muted);width:70px;display:flex;flex-direction:column">费M_out<input id="ge_'+i+'_co" type="number" step="0.1" value="'+c.costPerMOut+'"></label>'+
      '</div>'+
      '<details style="margin-top:6px"><summary style="font-size:12px;color:var(--muted);cursor:pointer">此渠道覆盖接口/模型名（可选，不填用上面共享的）</summary>'+
        '<div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap">'+
        '<label style="font-size:11px;color:var(--muted);flex:1;min-width:160px;display:flex;flex-direction:column">覆盖 Base URL<input id="ge_'+i+'_ob" value="'+escAttr(c.baseUrl)+'"></label>'+
        '<label style="font-size:11px;color:var(--muted);flex:1;min-width:120px;display:flex;flex-direction:column">覆盖模型<input id="ge_'+i+'_om" value="'+escAttr(c.model)+'"></label>'+
        '</div></details>'+
      '<div style="margin-top:6px;display:flex;gap:8px;align-items:center">'+
        '<button class="mini" onclick="gwEditTest('+i+')">连通性测试</button><span id="get_'+i+'"></span>'+
        '<button class="mini" style="color:var(--danger);margin-left:auto" onclick="gwEditRemove('+i+')">删除此渠道</button>'+
      '</div>'+
    '</div>';
  }).join('') : '<div style="color:var(--muted);font-size:12px;padding:6px 0">还没有 key 渠道，点「＋ 添加 key 渠道」</div>');
}

function gwEditRemove(i){
  if(editCtx.chans.length<=1){ alert('至少保留一个渠道'); return; }
  editCtx.chans.splice(i,1); renderGwEditChans();
}
function gwEditTest(i){
  const c=editCtx.chans[i]; if(!c)return;
  const key=(document.getElementById('ge_'+i+'_key')||{}).value||'';
  const T=document.getElementById('get_'+i); if(T)T.innerHTML='<span style="font-size:12px;color:var(--muted)">测试中…</span>';
  // 测当前值：key 用输入的，模型级接口作 fallback，测试时省略 chan.model 让后端继承模型级
  const ob=(document.getElementById('ge_'+i+'_ob')||{}).value||'';
  const om=(document.getElementById('ge_'+i+'_om')||{}).value||'';
  api.testChannel(editCtx.id,i,{ baseUrl:ob, apiKey:key, apiKeyTail:c.apiKeyTail, model:om }).then(r=>{
    if(T) T.innerHTML = r.ok
      ? '<span style="font-size:12px;color:var(--accent2)">✔ '+r.latency+'ms · '+(r.model||'')+'</span>'
      : '<span style="font-size:12px;color:var(--danger)">✘ '+(r.error||'失败')+'</span>';
  }).catch(e=>{ if(T)T.innerHTML='<span style="font-size:12px;color:var(--danger)">✘ '+e.message+'</span>'; });
}
async function saveGwEdit(){
  const name=(document.getElementById('geName').value||'').trim()||editCtx.id;
  collectEditChans();
  const models=gwCache.map(m=> m.id===editCtx.id
    ? { id:editCtx.id, name:name, baseUrl:editCtx.baseUrl, model:editCtx.model, channels:editCtx.chans.map(c=>({baseUrl:c.baseUrl,apiKey:c.apiKey,apiKeyTail:c.apiKeyTail,model:c.model,costPerM:c.costPerM,costPerMOut:c.costPerMOut})) }
    : { id:m.id, name:m.name, baseUrl:m.baseUrl||'', model:m.model||'', channels:(m.channels||[]).map(c=>({baseUrl:c.baseUrl||'',apiKey:'',apiKeyTail:c.apiKeyTail||'',model:c.model||'',costPerM:c.costPerM||0,costPerMOut:c.costPerMOut||0})) });
  const r=await api.saveGatewayConfig(models);
  if(r.ok){ closeModal(); renderGwList(); } else { alert('保存失败：'+(r.error||'未知')); }
}

function escAttr(s){ return String(s==null?'':s).replace(/"/g,'&quot;').replace(/</g,'&lt;'); }

async function renderGatewayCards(){
  async function redraw(){
    let data=null, err=null;
    try{ data=await api.gatewayUsage(); }catch(e){ err=String(e.message||e); }
    const S=document.getElementById('gwStats');
    if(!S)return;
    if(err||!data){
      S.innerHTML='<div class="card"><div style="padding:14px;color:var(--danger)">网关用量读取失败：'+(err||'空数据')+'</div></div>';
      return;
    }
    const t=data.total||{}, today=data.today||{}, byModel=data.byModel||{}, byBase=data.byBase||{}, recent=data.recent||[];
    // 汇总卡片
    S.innerHTML=
      '<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px">'+
      statCard('累计调用', fmtNum(t.calls), '次')+
      statCard('今日调用', fmtNum(today.calls), '次')+
      statCard('累计 Token', fmtNum(t.inTokens)+' / '+fmtNum(t.outTokens), '入/出')+
      statCard('容灾切换', fmtNum(t.fallbacks), '次')+
      statCard('累计费用', fmtCost(t.cost), '')+
      statCard('今日费用', fmtCost(today.cost), '')+
      '</div>';
    // 渠道可用性
    const C=document.getElementById('gwChannels');
    if(C){
      const urls=Object.entries(byBase||{}).sort((a,b)=>b[1]-a[1]);
      C.innerHTML = urls.length
        ? urls.map(u=>{
            const h=u[0].replace(/^https?:\/\//,'');
            return '<div class="card" style="padding:12px 14px;margin-bottom:8px"><div style="display:flex;justify-content:space-between;align-items:center"><span style="font-size:13px;color:var(--text);word-break:break-all">'+h+'</span><span class="chips">'+fmtNum(u[1])+' 次</span></div></div>';
          }).join('')
        : '<div class="card" style="padding:14px;color:var(--muted2)">暂无调用记录</div>';
    }
    // 按模型分布
    const M=document.getElementById('gwModels');
    if(M){
      const rows=Object.entries(byModel||{}).sort((a,b)=>b[1]-a[1]);
      const max=Math.max(1,...rows.map(r=>r[1]));
      M.innerHTML=rows.length
        ? rows.map(r=>{
            const w=Math.round(r[1]/max*100);
            return '<div style="margin-bottom:8px"><div style="display:flex;justify-content:space-between;font-size:13px;color:var(--muted);margin-bottom:3px"><span>'+r[0]+'</span><span>'+fmtNum(r[1])+' 次</span></div><div style="height:8px;background:var(--bg4);border-radius:4px"><div style="height:8px;background:var(--accent);border-radius:4px;width:'+w+'%"></div></div></div>';
          }).join('')
        : '<div class="card" style="padding:14px;color:var(--muted2)">暂无调用</div>';
    }
    // 最近 20 条
    const R=document.getElementById('gwRecent');
    if(R){
      R.innerHTML= recent.length
        ? '<div style="overflow-x:auto"><table style="width:100%;font-size:12px;border-collapse:collapse"><tr style="color:var(--muted2);text-align:left"><th style="padding:6px">时间</th><th>模型</th><th>渠道</th><th>Tokens</th><th>耗时</th><th>容灾</th></tr>'+
          recent.slice(-20).reverse().map(r=>{
            const ch=String(r.baseUrl||'').replace(/^https?:\/\//,'').slice(0,22);
            return '<tr style="border-top:1px solid var(--border)"><td style="padding:6px;white-space:nowrap">'+dtStr(r.ts)+'</td><td>'+String(r.model||'').slice(0,16)+'</td><td>#'+r.channelIdx+' '+ch+'</td><td>'+fmtNum(r.inTokens)+'/'+fmtNum(r.outTokens)+'</td><td>'+(r.latency||0)+'ms</td><td>'+(r.fallback?'<span style="color:var(--warn)">切</span>':'—')+'</td></tr>';
          }).join('')+'</table></div>'
        : '<div class="card" style="padding:14px;color:var(--muted2)">还没有网关调用</div>';
    }
  }
  await redraw();
}

function statCard(t,v,unit){
  return '<div class="card" style="text-align:center"><div style="font-size:12px;color:var(--muted);margin-bottom:4px">'+t+'</div><div style="font-size:20px;font-weight:700;color:var(--text)">'+v+'</div><div style="font-size:11px;color:var(--muted2);margin-top:2px">'+unit+'</div></div>';
}

function bindGatewayPage(){
  renderGwTokenInfo();
  renderGwList();
  renderGatewayCards();
  const A=document.getElementById('gwAddBtn'); if(A) A.onclick=openGwAddModal;
  document.getElementById('gwRecentTab') && null;
  setInterval(()=>{ if(document.getElementById('gwStats')) renderGatewayCards(); }, 20000);
}

/* ---- 关于 ---- */
function aboutPageHTML(){
  return pageHead('关于')+
    '<div class="card about" style="padding:0;overflow:hidden;border-radius:14px">'+
      '<iframe src="promo.html" style="width:100%;height:'+Math.floor((window.innerHeight||640)-70)+'px;border:0;display:block;background:#0d1117"></iframe>'+
    '</div>';
}

export function initSettings(){
  document.getElementById('settingsMenu').querySelectorAll('.menu-item').forEach(it=>it.onclick=()=>showSettingsPage(it.dataset.page));
  // backbtn 用全局函数名，需暴露到 window
  window.showSettingsMenu=showSettingsMenu;
  // 网关维护内联 onclick 回调
  window.gwEditTest=gwEditTest; window.gwEditRemove=gwEditRemove;
}