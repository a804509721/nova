/* ============================================================================
   Nova · 可拖拽分隔条（侧栏宽度 / 右栏宽度 / 终端高度）
   ----------------------------------------------------------------------------
   为什么单独一个文件：这三条分隔条只改 CSS 变量，不碰任何业务状态，
   放在 shell-enhance 里会和它的轮询/渲染逻辑纠缠。出问题可以直接摘掉。

   规则：
   - 只写 --side-w / --dock-w 和 #viewTerm 的 --term-h，布局全交给 CSS
   - 尺寸存 localStorage，刷新后复原；双击分隔条复位
   - 拖拽用 pointer capture：鼠标划过 iframe / xterm 也不会丢事件
   - 分隔条本身可聚焦，左右/上下键各调 16px（Shift 加速）
   ========================================================================== */
(function () {
  'use strict';

  var SIDE_KEY = 'nova.sideW';
  var DOCK_KEY = 'nova.dockW';
  var TERM_KEY = 'nova.termH';

  var $ = function (id) { return document.getElementById(id); };

  function num(v, dflt) {
    var n = parseInt(v, 10);
    return isFinite(n) ? n : dflt;
  }
  function read(key) {
    try { return num(localStorage.getItem(key), 0) || 0; } catch (e) { return 0; }
  }
  function write(key, v) {
    try { localStorage.setItem(key, String(v)); } catch (e) { /* 隐私模式忽略 */ }
  }

  /* ── 通用：一条竖直分隔条控制某一列的宽度 ───────────────────────────── */
  function bindColumn(opt) {
    var grip = $(opt.gripId);
    var target = $(opt.targetId);
    if (!grip || !target) return;

    var saved = read(opt.key);
    if (saved >= opt.min && saved <= opt.max) {
      document.documentElement.style.setProperty(opt.cssVar, saved + 'px');
    }

    var dragging = false;
    var startX = 0;
    var startW = 0;

    var clamp = function (w) {
      var max = Math.min(opt.max, Math.round(window.innerWidth * 0.5));
      return Math.max(opt.min, Math.min(max, w));
    };
    var current = function () {
      return target.getBoundingClientRect().width || opt.def;
    };

    grip.addEventListener('pointerdown', function (e) {
      if (opt.skip && opt.skip()) return;
      dragging = true;
      startX = e.clientX;
      startW = current();
      grip.classList.add('dragging');
      document.body.classList.add('nx-resizing-x');
      try { grip.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器 */ }
      e.preventDefault();
    });

    grip.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dx = e.clientX - startX;
      // 侧栏向右拖变宽；右栏向左拖变宽
      document.documentElement.style.setProperty(opt.cssVar, clamp(startW + (opt.invert ? -dx : dx)) + 'px');
    });

    var stop = function (e) {
      if (!dragging) return;
      dragging = false;
      grip.classList.remove('dragging');
      document.body.classList.remove('nx-resizing-x');
      write(opt.key, Math.round(current()));
      window.dispatchEvent(new Event('resize'));
      try { grip.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    grip.addEventListener('pointerup', stop);
    grip.addEventListener('pointercancel', stop);

    grip.addEventListener('dblclick', function () {
      document.documentElement.style.setProperty(opt.cssVar, opt.def + 'px');
      write(opt.key, opt.def);
      window.dispatchEvent(new Event('resize'));
    });

    grip.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      var step = e.shiftKey ? 48 : 16;
      var right = e.key === 'ArrowRight';
      if (opt.invert) right = !right;
      var w = clamp(current() + (right ? step : -step));
      document.documentElement.style.setProperty(opt.cssVar, w + 'px');
      write(opt.key, Math.round(w));
      window.dispatchEvent(new Event('resize'));
      e.preventDefault();
    });
  }

  /* ── 终端高度 ─────────────────────────────────────────────────────────── */
  function defaultTerm() {
    var stack = document.querySelector('.chatstack');
    var h = stack ? Math.round(stack.getBoundingClientRect().height * 0.42) : 300;
    return Math.max(132, Math.min(520, h));
  }
  function applyTerm(h) {
    var dock = $('viewTerm');
    if (dock) dock.style.setProperty('--term-h', h + 'px');
  }

  function initTerm() {
    var grip = $('termGrip');
    var dock = $('viewTerm');
    if (!grip || !dock) return;

    var saved = read(TERM_KEY);
    applyTerm(saved >= 132 ? saved : defaultTerm());

    var dragging = false;
    var startY = 0;
    var startH = 0;

    var clamp = function (h) {
      var stack = document.querySelector('.chatstack');
      var max = stack ? Math.round(stack.getBoundingClientRect().height * 0.78) : 600;
      return Math.max(132, Math.min(max, h));
    };

    grip.addEventListener('pointerdown', function (e) {
      dragging = true;
      startY = e.clientY;
      startH = dock.getBoundingClientRect().height;
      grip.classList.add('dragging');
      document.body.classList.add('nx-resizing-y');
      try { grip.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器 */ }
      e.preventDefault();
    });

    grip.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      // 往上拖 = 变高，所以取反
      applyTerm(clamp(startH - (e.clientY - startY)));
    });

    var stop = function (e) {
      if (!dragging) return;
      dragging = false;
      grip.classList.remove('dragging');
      document.body.classList.remove('nx-resizing-y');
      write(TERM_KEY, Math.round(dock.getBoundingClientRect().height));
      window.dispatchEvent(new Event('resize'));
      try { grip.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    grip.addEventListener('pointerup', stop);
    grip.addEventListener('pointercancel', stop);

    grip.addEventListener('dblclick', function () {
      var h = defaultTerm();
      applyTerm(h);
      write(TERM_KEY, h);
      window.dispatchEvent(new Event('resize'));
    });

    grip.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      var step = e.shiftKey ? 64 : 24;
      var h = clamp(dock.getBoundingClientRect().height + (e.key === 'ArrowUp' ? step : -step));
      applyTerm(h);
      write(TERM_KEY, Math.round(h));
      window.dispatchEvent(new Event('resize'));
      e.preventDefault();
    });

    // 窗口变矮时把超高高度收回来，避免抽屉顶到顶栏外面
    window.addEventListener('resize', function () {
      var cur = dock.getBoundingClientRect().height;
      if (cur > clamp(cur)) applyTerm(clamp(cur));
    });
  }

  function init() {
    bindColumn({
      gripId: 'sideGrip', targetId: 'convPanel', cssVar: '--side-w',
      key: SIDE_KEY, min: 208, max: 460, def: 264,
      skip: function () { return document.body.classList.contains('panel-hidden') || window.innerWidth <= 900; },
    });
    bindColumn({
      gripId: 'dockGrip', targetId: 'runDock', cssVar: '--dock-w',
      key: DOCK_KEY, min: 232, max: 560, def: 292, invert: true,
      skip: function () { return window.innerWidth <= 1180; },
    });
    initTerm();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
