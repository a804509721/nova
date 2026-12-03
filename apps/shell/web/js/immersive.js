/* ============================================================
   整体全屏
   ------------------------------------------------------------
   要的是「整个界面铺满」，不是只留对话：侧栏、右栏、立绘、悬浮
   浏览器、顶栏工具全部保留，只把外壳的 8px 边距和圆角去掉，
   让 app 贴满视口。想单独收起助手/侧栏有各自的按钮，全屏不管。
   退出三条路：按钮、Esc、浏览器自己的退出全屏（fullscreenchange）。
   ============================================================ */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TIP_ON = '退出全屏（Esc）';
  const TIP_OFF = '整体全屏（Ctrl+Shift+F）';

  const isOn = () => document.body.classList.contains('immersive');

  function sync(on) {
    document.body.classList.toggle('immersive', on);
    const btn = $('btnImmersive');
    if (btn) {
      btn.title = on ? TIP_ON : TIP_OFF;
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    // 正文列宽变了：滚回底部，别看起来停在半空
    const msgs = $('msgs');
    if (msgs) msgs.scrollTop = msgs.scrollHeight;
  }

  async function enter() {
    sync(true);
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
    } catch {
      /* 不允许真全屏（iframe / 浏览器策略）就只把外壳铺满，功能不受影响 */
    }
  }

  async function exit() {
    sync(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
    } catch {}
  }

  function toggle() { isOn() ? exit() : enter(); }

  function bind() {
    const btn = $('btnImmersive');
    if (btn) {
      btn.addEventListener('click', toggle);
      // 首屏就把提示统一成同一条，别让 HTML 里写一份、JS 里又换一份
      btn.title = isOn() ? TIP_ON : TIP_OFF;
      btn.setAttribute('aria-pressed', isOn() ? 'true' : 'false');
    }

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
        e.preventDefault();
        toggle();
        return;
      }
      // 真全屏时 Esc 归浏览器管（会走 fullscreenchange），这里只兜视觉沉浸那种情况
      if (e.key === 'Escape' && isOn() && !document.fullscreenElement) exit();
    });

    // 用户从浏览器侧退出全屏（Esc / 系统手势）时，把沉浸态一起收掉，
    // 否则会停在「没有地址栏、也没有侧栏」的中间状态里。
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && isOn()) sync(false);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
