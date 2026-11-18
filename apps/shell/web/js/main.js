/* ===== 入口：装配所有模块并启动 ===== */
import { state, els, bindEls } from './state.js';
import { switchView, initChat } from './views/chat.js';
// 右侧运行面板：计划 + 命令。过程不进正文，只在这里滚。
import { bindDock } from './views/rundock.js';
import { initModels, loadConvs } from './views/conv.js';
import { initNotif, loadNotifs } from './views/notif.js';
import { initSettings } from './views/settings.js';
import { loadSkills, loadHermesSkills } from './views/skills.js';
import { initModal } from './modal.js';
import { connect, initHeartbeat, showRunning } from './ws.js';
import { loadFiles, initProjects, loadProjects } from './views/files.js';
import { initTasks } from './views/tasks.js';
import { initMemory, loadMemory } from './views/memory.js';
import { bindTerm, closeTermOverlay } from './views/terminal.js';
import { initApps } from './views/apps.js';
import { initLang, setLang, getLang, applyI18n } from './i18n.js';
import { renderShelf } from './views/library.js';
import { initSkillsView, loadMcpView, bindMemoryBack } from './views/extensions.js';
import { openPairing } from './views/pair.js';

/* Android 手机返回键：逐级返回 */
function handleBack(){
  try{
    if(els.modal.classList.contains('show')){import('./modal.js').then(m=>m.closeModal());return true;}
    if(els.notifPanel.classList.contains('show')){els.notifPanel.classList.remove('show');return true;}
    // 终端抽屉开着：先关终端
    if(document.getElementById('viewTerm').classList.contains('active')){closeTermOverlay();return true;}
    // 设置页：先回设置菜单，再回聊天
    if(document.getElementById('viewSettings').classList.contains('active')){
      if(window.showSettingsMenu && els.settingsPage.style.display!=='none'){window.showSettingsMenu();return true;}
      switchView('Chat');return true;
    }
    if(document.getElementById('viewFiles').classList.contains('active')){
      const cwd=els.fileHead.dataset.cwd||'';
      if(cwd){const parts=cwd.split('/');parts.pop();loadFiles(parts.join('/'));return true;}
      switchView('Chat');return true;
    }
    if(document.getElementById('viewLibrary').classList.contains('active')){
      if(_libBack())return true;
      switchView('Chat');return true;
    }
    if(!document.getElementById('viewChat').classList.contains('active')){switchView('Chat');return true;}
    return false;
  }catch(e){ return true; } // 任何异常都拦截，避免返回键直接退出应用
}

const _libBack = () => { if(window.libraryBack && window.libraryBack()) return true; return false; };

function init(){
  // 应用已保存的主题（默认浅色）——用 try/catch，绝不阻断后续初始化
  try{
    const st=localStorage.getItem('nova-theme')||'light';
    document.documentElement.setAttribute('data-theme',st);
  }catch(e){}
  bindEls();
  // 返回键监听提前注册：确保任何后续错误都不会导致返回键失效（直接退出应用）
  history.pushState(null,'');
  window.addEventListener('popstate',()=>{ if(handleBack())history.pushState(null,''); });
  window.__nova_state = state; // 调试用
  window.__nova_els = els;
  // 原生层(APK)物理返回键转发入口：返回 true=已处理层级，false=聊天主页(到底)
  window.__novaBackKey = ()=>handleBack();
  initModal();
  initChat();
  initModels();
  loadConvs();
  initNotif();
  initSettings();
  initHeartbeat();
  // 左侧导航
  // 侧栏开合：桌面用侧栏内按钮，窄屏抽屉用聊天头汉堡按钮
  const togglePanel=()=>document.body.classList.toggle('panel-hidden');
  const _bs=document.getElementById('btnSide');if(_bs)_bs.onclick=togglePanel;
  const _bsm=document.getElementById('btnSideM');if(_bsm)_bsm.onclick=togglePanel;
  // 导航统一委托：以前每个 tab 按 id 单独绑 onclick，加了新页忘了绑 =「页加了但点不动」
  // （2026-11-18 出现过两次）。现在由容器代理，只要按钮上有 data-v 就能点；
  // 需要额外初始化的视图在 VIEW_INIT 里登记一行即可。
  const VIEW_INIT = {
    Skills: initSkillsView,
    Mcp: loadMcpView,
    Library: renderShelf,
    Memory: initMemory,
  };
  initLang();
  const _langBtn = document.getElementById('nxLangBtn');
  if (_langBtn) _langBtn.onclick = () => setLang(getLang() === 'zh-CN' ? 'en-US' : 'zh-CN');
  const _pairBtn = document.getElementById('pairBtn');
  if (_pairBtn) _pairBtn.onclick = () => openPairing();
  // 配对手机：无 data-v，不走导航代理，单独绑（否则按钮点了没反应）

  const _nav = document.querySelector('.cp-nav');
  if (_nav) {
    _nav.addEventListener('click', (e) => {
      const btn = e.target.closest('.tabitem[data-v]');
      if (!btn) return;
      const view = btn.dataset.v;
      switchView(view);
      const init = VIEW_INIT[view];
      if (init) { try { init(); } catch (err) { console.error('[nav] ' + view + ' 初始化失败:', err); } }
      if (getLang() !== 'zh-CN') setTimeout(() => applyI18n(document.body), 0);
    });
  }
  document.getElementById('btnRunning').onclick=()=>showRunning();
  bindTerm();
  bindDock(); // 运行面板：宽屏默认打开，窄屏默认收起（见 rundock.js）
  initApps();
  // 设置视图关闭 → 回聊天
  window.closeFuncDrawer=()=>switchView('Chat');
  initTasks();
  initMemory();
  loadMemory();
  bindMemoryBack();
  initProjects();
  loadProjects();
  // 数据加载
  loadNotifs();
  loadSkills();
  loadHermesSkills();
  connect();
}

if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);
else init();