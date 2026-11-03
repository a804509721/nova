/* ===== 入口：装配所有模块并启动 ===== */
import { state, els, bindEls } from './state.js';
import { switchView, initChat } from './views/chat.js';
import { initModels } from './views/conv.js';
import { initNotif, loadNotifs } from './views/notif.js';
import { initSettings } from './views/settings.js';
import { loadSkills, loadHermesSkills } from './views/skills.js';
import { initModal } from './modal.js';
import { connect, initHeartbeat, showRunning } from './ws.js';
import { loadFiles, initProjects, loadProjects } from './views/files.js';
import { initTasks } from './views/tasks.js';
import { initMemory, loadMemory } from './views/memory.js';
import { bindTerm } from './views/terminal.js';
import { renderShelf } from './views/library.js';

/* Android 手机返回键：逐级返回 */
function handleBack(){
  try{
    if(els.modal.classList.contains('show')){import('./modal.js').then(m=>m.closeModal());return true;}
    if(els.notifPanel.classList.contains('show')){els.notifPanel.classList.remove('show');return true;}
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
  // 应用已保存的主题（默认深紫）——用 try/catch，绝不阻断后续初始化
  try{ const st=localStorage.getItem('zhx_theme')||'dark-purple'; document.documentElement.setAttribute('data-theme',st); }catch(e){}
  bindEls();
  // 返回键监听提前注册：确保任何后续错误都不会导致返回键失效（直接退出应用）
  history.pushState(null,'');
  window.addEventListener('popstate',()=>{ if(handleBack())history.pushState(null,''); });
  window.__zhx_state = state; // 调试用
  window.__zhx_els = els;
  // 原生层(APK)物理返回键转发入口：返回 true=已处理层级，false=聊天主页(到底)
  window.__zhxBackKey = ()=>handleBack();
  initModal();
  initChat();
  initModels();
  initNotif();
  initSettings();
  initHeartbeat();
  // 顶部按钮
  document.getElementById('btnSide').onclick=()=>switchView('Side');
  document.getElementById('tabSettings').onclick=()=>openFuncDrawer();
  document.getElementById('tabLibrary').onclick=()=>{switchView('Library');renderShelf();};
  document.getElementById('tabFiles').onclick=()=>switchView('Files');
  document.getElementById('tabTasks').onclick=()=>switchView('Tasks');
  document.getElementById('tabChat').onclick=()=>switchView('Chat');
  document.getElementById('btnRunning').onclick=()=>showRunning();
  document.getElementById('btnMemory').onclick=()=>{switchView('Memory');closeMore();};
  bindTerm();
  // 更多菜单
  const moreMenu=document.getElementById('moreMenu');
  document.getElementById('btnMore').onclick=e=>{e.stopPropagation();moreMenu.classList.toggle('show');};
  window.closeMore=()=>moreMenu.classList.remove('show');
  // 功能侧边栏抽屉
  window.openFuncDrawer=()=>{const d=document.getElementById('viewSettings');const mask=document.getElementById('drawerMask');d.classList.add('open');mask.style.display='block';document.getElementById('tabSettings').classList.add('on');};
  window.closeFuncDrawer=()=>{const d=document.getElementById('viewSettings');const mask=document.getElementById('drawerMask');d.classList.remove('open');mask.style.display='none';document.getElementById('tabSettings').classList.remove('on');};
  document.addEventListener('click',e=>{if(!moreMenu.contains(e.target)&&e.target.id!=='btnMore')moreMenu.classList.remove('show');});
  initTasks();
  initMemory();
  loadMemory();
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