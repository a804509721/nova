/* ============================================================
   桌面助手显示开关
   ------------------------------------------------------------
   顶栏眼睛按钮切 body.assistant-hidden，状态存本地。
   只管显示，不动 assistant.js 的动作/位置逻辑——下次显示时
   立绘还在用户上次拖到的地方。
   ============================================================ */
(function () {
  'use strict';

  const KEY = 'nova.assistant.hidden';
  const $ = (id) => document.getElementById(id);

  function hidden() {
    try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
  }

  function apply() {
    const off = hidden();
    document.body.classList.toggle('assistant-hidden', off);
    const btn = $('btnAssistantToggle');
    if (btn) {
      btn.title = off ? '显示桌面助手' : '隐藏桌面助手';
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-pressed', off ? 'true' : 'false');
    }
  }

  function bind() {
    const btn = $('btnAssistantToggle');
    if (btn) btn.addEventListener('click', () => {
      try { localStorage.setItem(KEY, hidden() ? '0' : '1'); } catch {}
      apply();
    });
    apply();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
