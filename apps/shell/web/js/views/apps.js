/* ===== 应用中心：外挂应用卡片 + iframe 打开 ===== */
import { els } from '../state.js';
import { switchView } from './chat.js';
import { renderShelf } from './library.js';
import { api } from '../api.js';
import { esc } from '../utils.js';

/* 应用注册表：站内反代 / 站内视图。外部地址一律从 /api/integrations 读取，不写死 IP */
const APPS = [
  { id:'novel', name:'小说工作台', desc:'《概念空间》webnovel 可视化面板：章节/实体/伏笔/统计', icon:'📖',
    color:'#a78bfa', url:'/novel/', external:'' },
  { id:'dsh', name:'DeepSeek Harness', desc:'dsh 编码 Agent 工作台（Nova 网关 × 火山）', icon:'◆',
    color:'#4ecb8f', url:'/dsh/', external:'' },
  { id:'shelf', name:'书架', desc:'电子书与收藏阅读', icon:'📚', color:'#e0a458', view:'Library' },
];

let current = null;

export async function renderApps(){
  const g = els.appsGrid;
  if(!g) return;
  let integ = [];
  try { const r = await api.integrations(); integ = (r && r.integrations) || []; } catch {}
  const status = integ.filter(x => x.id !== 'mcp').map(x =>
    '<div class="apphint">' + esc(x.name) + '：' +
    (x.configured ? '已配置 <code>' + esc(x.value) + '</code>' : '未配置') +
    (x.configured ? '' : ' <button class="btn" data-cfg="1">去配置</button>') +
    '</div>').join('');
  g.innerHTML = APPS.map(a=>`
    <div class="appcard" data-id="${a.id}" style="--appc:${a.color}">
      <span class="ac-icon">${a.icon}</span>
      <div class="ac-body"><div class="ac-name">${a.name}</div><div class="ac-desc">${a.desc}</div></div>
      <span class="ac-go">打开 ›</span>
    </div>`).join('')
    + status
    + '<div class="apphint">外挂应用由 plugins/proxies 配置驱动反代接入；外部服务地址在设置 / NOVA_APP_CENTER_URL 等环境变量里配置。</div>';
  g.querySelectorAll('.appcard').forEach(c=>c.onclick=()=>openApp(c.dataset.id));
  g.querySelectorAll('[data-cfg]').forEach(b=>b.onclick=()=>switchView('Settings'));
}

export function openApp(id){
  const a = APPS.find(x=>x.id===id);
  if(!a) return;
  // 站内视图型应用（如书架）：直接切视图，不走 iframe
  if(a.view){ if(a.view==='Library')renderShelf(); switchView(a.view); return; }
  current = a;
  els.appsGrid.style.display='none';
  els.appFrame.style.display='flex';
  els.appFrameTitle.textContent = a.icon+' '+a.name;
  els.appFrameOpen.href = a.external || a.url;
  els.appFrameHost.src = a.url;
}

export function closeApp(){
  current = null;
  els.appFrame.style.display='none';
  els.appsGrid.style.display='';
  els.appFrameHost.src = 'about:blank';
}

export function initApps(){
  if(!els.appsGrid) return;
  renderApps();
  const back=document.getElementById('appFrameBack');
  if(back)back.onclick = closeApp;
  document.getElementById('tabApps').onclick = ()=>{ if(!current)renderApps(); switchView('Apps'); };
}
