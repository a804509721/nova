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
import { initBrowser } from './views/browser.js';
import { initApps } from './views/apps.js';
import { initAssistant } from './assistant.js';
import { initLang, setLang, getLang, applyI18n } from './i18n.js';
import { renderShelf } from './views/library.js';
import { initSkillsView, loadMcpView, bindMemoryBack } from './views/extensions.js';
import { openPairing } from './views/pair.js';
import './views/replay.js';   // 过程胶片：自带浮动入口，副作用导入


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

  // 导航分组折叠：默认只展开「当前视图所在的组」，其余收起——
  // 17 个导航项全摊开会把会话列表压到只剩一条（2026-11-19 现场：用户只看到一个对话）。
  const NAV_COLLAPSE_KEY = 'nova.navCollapsed';
  const groupOfView = (view) => {
    const btn = document.querySelector('.cp-nav .tabitem[data-v="' + view + '"]');
    const grp = btn && btn.closest('.navgroup');
    return grp ? grp.dataset.group : null;
  };
  const setCollapsed = (groupName, collapsed) => {
    const grp = [...document.querySelectorAll('.cp-nav .navgroup')].find(g => g.dataset.group === groupName);
    if (!grp) return;
    // 手风琴：展开一组就收起其余组。否则点几下「内容 + 运行 + 扩展」全开着，
    // 导航长到 450px 又把会话列表挤没了（现场复现过），系统组还得滚动才看得见。
    if (!collapsed) {
      document.querySelectorAll('.cp-nav .navgroup').forEach(g => {
        if (g !== grp) g.classList.add('collapsed');
      });
    }
    grp.classList.toggle('collapsed', !!collapsed);
    saveNavState();
  };
  const saveNavState = () => {
    const collapsed = [...document.querySelectorAll('.cp-nav .navgroup.collapsed')].map(g => g.dataset.group);
    try { localStorage.setItem(NAV_COLLAPSE_KEY, JSON.stringify(collapsed)); } catch {}
  };
  const applyNavState = (activeView) => {
    let collapsed = null;
    try { collapsed = JSON.parse(localStorage.getItem(NAV_COLLAPSE_KEY) || 'null'); } catch {}
    if (!Array.isArray(collapsed)) {
      // 首次：只留当前视图那一组，别的一组都收起
      const keep = groupOfView(activeView || 'Chat');
      collapsed = [...document.querySelectorAll('.cp-nav .navgroup')]
        .map(g => g.dataset.group).filter(g => g !== keep);
    }
    document.querySelectorAll('.cp-nav .navgroup').forEach(g => {
      g.classList.toggle('collapsed', collapsed.includes(g.dataset.group));
    });
    // 手风琴兜底：旧版本存下来的状态可能有多组同时展开（那时是加法不是覆盖）
    const open = [...document.querySelectorAll('.cp-nav .navgroup:not(.collapsed)')];
    if (open.length > 1) {
      const keep = groupOfView(activeView || 'Chat');
      open.forEach(g => { if (g.dataset.group !== keep) g.classList.add('collapsed'); });
      saveNavState();
    }
  };
  applyNavState('Chat');
  document.querySelectorAll('.cp-nav .navgroup-h').forEach(h => {
    h.addEventListener('click', () => {
      const grp = h.closest('.navgroup');
      setCollapsed(grp.dataset.group, !grp.classList.contains('collapsed'));
    });
  });

  const _nav = document.querySelector('.cp-nav');
  if (_nav) {
    _nav.addEventListener('click', (e) => {
      const btn = e.target.closest('.tabitem[data-v]');
      if (!btn) return;
      const view = btn.dataset.v;
      switchView(view);
      const init = VIEW_INIT[view];
      if (init) { try { init(); } catch (err) { console.error('[nav] ' + view + ' 初始化失败:', err); } }
      const g = groupOfView(view);
      if (g) setCollapsed(g, false);
      if (getLang() !== 'zh-CN') setTimeout(() => applyI18n(document.body), 0);
    });
  }
  document.getElementById('btnRunning').onclick=()=>showRunning();
  bindTerm();
  initBrowser();
  bindDock(); // 运行面板：宽屏默认打开，窄屏默认收起（见 rundock.js）
  initApps();
  initAssistant();  // 桌面助手：立绘 + 气泡 + 表情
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
  // 桌面助手请求打开功能视图（解耦事件桥）
  window.addEventListener('nova-assistant-open',function(e){
    try{ switchView(e.detail.view); }catch(err){ console.warn('[assistant] open view failed',err); }
  });
}

if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);
else init();