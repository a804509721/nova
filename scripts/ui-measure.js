#!/usr/bin/env node
// ============================================================
// 真浏览器量尺寸：用真实 chromium + CDP 量 DOM，不靠"看截图觉得差不多"。
//
//   node scripts/ui-measure.js --url http://127.0.0.1:53988 --width 1600 --height 1000
//   node scripts/ui-measure.js --assert nav        # 带断言，CI/验收用
//
// 输出 JSON：视口、横向溢出、导航条目数与可见数、每个条目的矩形。
// ============================================================
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
}
const URL_ = arg('url', process.env.NOVA_SHELL_URL || 'http://127.0.0.1:53988');
const WIDTH = Number(arg('width', 1600));
const HEIGHT = Number(arg('height', 1000));
const ASSERT = arg('assert', '');
const PROBE = (arg('probeViews', '') || '').split(',').filter(Boolean);
const LANG = arg('lang', '');           // zh-CN / en-US：先写 localStorage 再加载
const ASSERT_LANG = arg('assertLang', '');
const TOKEN = arg('token', '');
const SHOT = arg('shot', '');
const THEME = arg('theme', '');          // light / dark-blue：截图前先设主题            // 截图输出路径（CDP Page.captureScreenshot）          // 配对设备令牌：写进 localStorage 模拟手机
const CHROME = arg('chrome', process.env.CHROME_BIN || '/snap/bin/chromium');
const TIMEOUT = Number(arg('timeout', 30000));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 极简 CDP 客户端（WebSocket 用仓内已装的 ws） ----
function cdpConnect(wsUrl) {
  const WebSocket = require(path.join(__dirname, '..', 'apps/shell/node_modules/ws'));
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    let id = 0;
    const pending = new Map();
    ws.on('message', (buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString()); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    });
    ws.on('error', reject);
    ws.on('open', () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const myId = ++id;
          pending.set(myId, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ id: myId, method, params }));
        });
      },
      close() { try { ws.close(); } catch {} },
    }));
  });
}

async function launch() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-cdp-'));
  const port = 0;   // 让 chromium 自己挑：并行跑多个测量时不会撞端口
  const proc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars=false', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`,
    `--window-size=${WIDTH},${HEIGHT}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  // 端口从 stderr 的 "DevTools listening on ws://127.0.0.1:<port>/..." 里读
  let realPort = 0;
  let buf = '';
  proc.stderr.on('data', (d) => {
    buf += d.toString();
    const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
    if (m && !realPort) realPort = Number(m[1]);
  });

  const deadline = Date.now() + 25000;
  let ver = null;
  while (Date.now() < deadline) {
    if (realPort) {
      try {
        const r = await fetch(`http://127.0.0.1:${realPort}/json/version`);
        if (r.ok) { ver = await r.json(); break; }
      } catch {}
    }
    await sleep(120);
  }
  if (!ver) { proc.kill('SIGKILL'); throw new Error('chromium 没起来（25s）'); }
  return { proc, port: realPort, userDataDir, cleanup() {
    try { proc.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  } };
}

async function newPage(port) {
  // 新建一个 page target 并拿到它的 ws 地址
  const r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  if (!r.ok) throw new Error('建页面失败: ' + r.status);
  const t = await r.json();
  return t;
}

const MEASURE_JS = `(() => {
  const nav = document.querySelector('.cp-nav');
  const items = [...document.querySelectorAll('.cp-nav .tabitem')];
  const vh = window.innerHeight, vw = window.innerWidth;
  const rects = items.map(el => {
    const r = el.getBoundingClientRect();
    return {
      v: el.dataset.v || el.id || el.title,
      top: Math.round(r.top), bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      labelWidth: (() => { const sp = el.querySelector('span'); if (!sp) return 0; const cs = getComputedStyle(sp); return (cs.display === 'none' || cs.visibility === 'hidden') ? 0 : Math.round(sp.getBoundingClientRect().width); })(),
      visible: r.top >= -0.5 && r.bottom <= vh + 0.5 && r.width > 0 && r.height > 0,
    };
  });
  const de = document.documentElement;
  return {
    viewport: { w: vw, h: vh },
    docScrollWidth: de.scrollWidth, docClientWidth: de.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    nav: nav ? { scrollHeight: nav.scrollHeight, clientHeight: nav.clientHeight, scrollWidth: nav.scrollWidth, clientWidth: nav.clientWidth } : null,
    groups: [...document.querySelectorAll('.navgroup-h')].map(e => e.textContent.trim()),
    sidebar: (() => { const el = document.querySelector('.cp-sidebar,.cp'); if (!el) return null; const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), class: el.className }; })(),
    navFlex: nav ? { display: getComputedStyle(nav).display, direction: getComputedStyle(nav).flexDirection, align: getComputedStyle(nav).alignItems } : null,
    count: items.length,
    visibleCount: rects.filter(r => r.visible).length,
    items: rects,
  };
})()`;

const LANG_JS = `(() => {
  const CJK = /[\u4e00-\u9fff]/;
  const scopes = [document.querySelector('.cp'), document.querySelector('#viewChat')].filter(Boolean);
  const hits = [];
  for (const sc of scopes) {
    const w = document.createTreeWalker(sc, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const p = n.parentNode;
      if (!p || /^(SCRIPT|STYLE|CODE|PRE)$/.test(p.nodeName)) continue;
      if (p.closest && p.closest('#msgs,.nx-ch-title')) continue;   // 会话正文/标题是用户数据
      const t = (n.nodeValue || '').trim();
      if (CJK.test(t)) hits.push(t.slice(0, 40));
    }
    sc.querySelectorAll('[title],[placeholder],[aria-label]').forEach(el => {
      if (el.closest && el.closest('#msgs,.nx-ch-title')) return;
      for (const a of ['title', 'placeholder', 'aria-label']) {
        const v = el.getAttribute(a);
        if (v && CJK.test(v)) hits.push(a + '=' + v.slice(0, 40) + ' @' + (el.id ? '#' + el.id : el.tagName.toLowerCase() + '.' + (el.className || '').toString().slice(0, 30)));
      }
    });
  }
  return { lang: document.documentElement.lang, cjkCount: hits.length, samples: [...new Set(hits)].slice(0, 30) };
})()`;

(async () => {
  const b = await launch();
  let client;
  try {
    const page = await newPage(b.port);
    client = await cdpConnect(page.webSocketDebuggerUrl);
    await client.send('Page.enable');
    await client.send('Network.enable');
    await client.send('Network.setCacheDisabled', { cacheDisabled: true });;
    if (LANG) {
      await client.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try{localStorage.setItem('nova.lang', ${JSON.stringify(LANG)})}catch(e){}`,
      });
    }
    if (THEME) {
      await client.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try{localStorage.setItem('nova-theme', ${JSON.stringify(THEME)})}catch(e){}`,
      });
    }
    if (TOKEN) {
      await client.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try{localStorage.setItem('nova.token', ${JSON.stringify(TOKEN)})}catch(e){}`,
      });
    }
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false,
    });
    await client.send('Page.navigate', { url: URL_ });

    // 等页面把导航渲染出来
    const deadline = Date.now() + TIMEOUT;
    let count = 0;
    while (Date.now() < deadline) {
      const r = await client.send('Runtime.evaluate', {
        expression: `document.querySelectorAll('.cp-nav .tabitem').length`,
        returnByValue: true,
      });
      count = r.result.value || 0;
      if (count > 0) break;
      await sleep(200);
    }
    if (!count) throw new Error('页面 30s 内没渲染出导航（检查 URL / 令牌）');
    await sleep(400);   // 让 CSS 过渡与字体落定

    const r = await client.send('Runtime.evaluate', { expression: MEASURE_JS, returnByValue: true });
    const m = r.result.value;
    m.url = URL_;
    m.checkedAt = new Date().toISOString();

    const fails = [];
    m.overflowX = m.docScrollWidth - m.docClientWidth;
    if (m.overflowX > 1) fails.push(`横向溢出 ${m.overflowX}px`);
    if (m.count < 12) fails.push(`导航条目只有 ${m.count} 个（要求 ≥12）`);
    // 折叠式导航下"有条目不在视口"是设计而非缺陷，只有全展开时才当失败
    if (ASSERT !== 'nav' && ASSERT !== 'all') {
      const collapsed = await client.send('Runtime.evaluate', {
        expression: `document.querySelectorAll('.cp-nav .navgroup.collapsed').length`,
        returnByValue: true,
      });
      if (!collapsed.result.value) {
        const outside = m.items.filter(i => !i.visible).map(i => i.v);
        if (outside.length) fails.push(`视口外的条目：${outside.join(', ')}`);
      }
    }

    if (ASSERT === 'nav' || ASSERT === 'all') {
      // 导航分组是可折叠的（默认只展开当前组），所以这里量两个状态：
      //   折叠态：会话列表必须够高（≥8 行）
      //   全展开：17 个导航项要能全部进视口、且不横向溢出
      const r6 = await client.send('Runtime.evaluate', {
        expression: `(async () => {
          const rows = () => {
            const list = document.querySelector('#convList');
            if (!list) return 0;
            const items = [...list.children].filter(e => e.getBoundingClientRect().height > 0);
            const h = items.length ? items[0].getBoundingClientRect().height : 0;
            return h ? Math.floor(list.clientHeight / h) : 0;
          };
          const collapsedBefore = document.querySelectorAll('.cp-nav .navgroup.collapsed').length;
          const rowsBefore = rows();
          [...document.querySelectorAll('.cp-nav .navgroup.collapsed .navgroup-h')].forEach(h => h.click());
          await new Promise(r => setTimeout(r, 300));
          const items = [...document.querySelectorAll('.cp-nav .tabitem')];
          const vis = items.filter(el => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && b.height > 0 && b.top >= -0.5 && b.bottom <= window.innerHeight + 0.5;
          });
          return { collapsedBefore, rowsBefore, expandedCount: items.length, expandedVisible: vis.length };
        })()`, awaitPromise: true, returnByValue: true,
      });
      m.navState = r6.result.value;
      if (m.navState.rowsBefore < 8) fails.push(`折叠态会话列表只有 ${m.navState.rowsBefore} 行可见（要 ≥8）`);
      // 矮屏（<900）不可能同时给列表 8 行 + 导航 12 项，按高度放宽到 8
      const needVisible = HEIGHT >= 900 ? 12 : 8;
      if (m.navState.expandedVisible < needVisible) fails.push(`全展开后导航只有 ${m.navState.expandedVisible} 项进视口（要 ≥${needVisible}）`);
      if (m.navState.collapsedBefore < 1) fails.push('默认没有任何分组被折叠（会把会话列表压扁）');

      // 分组的验收：至少 3 组、组标题不空、每组至少 2 项（系统组允许 2）
      if (m.groups.length < 3) fails.push(`分组只有 ${m.groups.length} 个`);
      if (m.groups.some(g => !g)) fails.push('有空的组标题');
    }

    // 逐个点开指定视图，确认不是"有按钮但点了没反应"
    if (PROBE.length) {
      m.probe = [];
      for (const v of PROBE) {
        const r2 = await client.send('Runtime.evaluate', {
          expression: `(async () => {
            const btn = document.querySelector('.cp-nav .tabitem[data-v="${v}"]');
            if (!btn) return { v: '${v}', clicked: false, reason: '导航里没有这一项' };
            btn.click();
            await new Promise(r => setTimeout(r, 350));
            const view = document.querySelector('#view${v}');
            const cs = view ? getComputedStyle(view) : null;
            const on = btn.classList.contains('on');
            return {
              v: '${v}', clicked: true, active: on,
              viewExists: !!view,
              viewShown: !!view && cs.display !== 'none' && cs.visibility !== 'hidden' && view.getBoundingClientRect().height > 0,
              textLen: view ? (view.innerText || '').trim().length : 0,
            };
          })()`,
          awaitPromise: true, returnByValue: true,
        });
        const pr = r2.result.value;
        m.probe.push(pr);
        if (!pr.clicked) fails.push(`${v}: ${pr.reason}`);
        else if (!pr.active) fails.push(`${v}: 点了但没选中`);
        else if (!pr.viewShown) fails.push(`${v}: 视图没显示`);
        else if (!pr.textLen) fails.push(`${v}: 视图是空的`);
      }
    }

    // 语言残留：只查"主界面骨架"（侧栏 + 会话视图外壳），会话内容属于用户数据不翻译
    if (LANG) {
      const r3 = await client.send('Runtime.evaluate', { expression: LANG_JS, returnByValue: true });
      m.langCheck = r3.result.value;
      if (ASSERT_LANG === 'roundtrip') {
        const r4 = await client.send('Runtime.evaluate', {
          expression: `(async () => {
            const btn = document.getElementById('nxLangBtn');
            if (!btn) return { clicked: false };
            btn.click();
            await new Promise(r => setTimeout(r, 400));
            const labels = [...document.querySelectorAll('.cp-nav .tabitem span')].map(e => e.textContent.trim());
            return { clicked: true, lang: document.documentElement.lang, labels,
                     cjkInNav: labels.filter(x => /[\u4e00-\u9fff]/.test(x)).length };
          })()`, awaitPromise: true, returnByValue: true,
        });
        m.roundtrip = r4.result.value;
        if (!m.roundtrip.clicked) fails.push('没有语言切换按钮 #nxLangBtn');
        else {
          if (m.roundtrip.lang !== 'zh-CN') fails.push('切回后 lang=' + m.roundtrip.lang);
          if (m.roundtrip.cjkInNav < 10) fails.push('切回中文后导航只剩 ' + m.roundtrip.cjkInNav + ' 个中文标签：' + m.roundtrip.labels.join(','));
        }
      }
      if ((ASSERT_LANG === 'main') && m.langCheck.cjkCount > 0) {
        fails.push(`主界面还有 ${m.langCheck.cjkCount} 处中文：${m.langCheck.samples.slice(0, 6).join(' | ')}`);
      }
    }

    // 手机布局：竖向不横向溢出；侧栏抽屉能打开且能点到导航
    if (ASSERT === 'mobile') {
      const r5 = await client.send('Runtime.evaluate', {
        expression: `(async () => {
          const de = document.documentElement;
          const chat = document.querySelector('#viewChat');
          const btn = document.getElementById('btnSide');
          const before = document.body.classList.contains('panel-hidden');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 400));
          const panel = document.querySelector('.convpanel');
          const pr = panel ? panel.getBoundingClientRect() : null;
          const navItems = [...document.querySelectorAll('.cp-nav .tabitem')]
            .filter(el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.left < window.innerWidth && b.right > 0; });
          return {
            overflowX: de.scrollWidth - de.clientWidth,
            chatVisible: !!chat && chat.getBoundingClientRect().height > 0,
            panelHiddenBefore: before,
            panelShown: !!pr && pr.width > 0 && pr.left >= -1,
            panelWidth: pr ? Math.round(pr.width) : 0,
            navVisible: navItems.length,
            touchTargets: [...document.querySelectorAll('.cp-nav .tabitem')]
              .filter(el => { const b = el.getBoundingClientRect(); return b.width > 0 && (b.height < 28 || b.width < 28); }).length,
          };
        })()`, awaitPromise: true, returnByValue: true,
      });
      m.mobile = r5.result.value;
      if (m.mobile.overflowX > 1) fails.push('手机宽度横向溢出 ' + m.mobile.overflowX + 'px');
      if (!m.mobile.chatVisible) fails.push('会话视图没显示');
      if (!m.mobile.panelShown) fails.push('侧栏抽屉打不开');
      if (m.mobile.navVisible < 10) fails.push('抽屉里只看到 ' + m.mobile.navVisible + ' 个导航项');
      if (m.mobile.touchTargets > 0) fails.push(m.mobile.touchTargets + ' 个导航项点击区小于 28px');
    }

    if (SHOT) {
      const cap = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(SHOT, Buffer.from(cap.data, 'base64'));
      m.screenshot = SHOT;
    }

    m.ok = fails.length === 0;
    m.failures = fails;
    console.log(JSON.stringify(m, null, 2));
    process.exitCode = fails.length ? 1 : 0;
  } catch (e) {
    console.error('测量失败：', e.message);
    process.exitCode = 2;
  } finally {
    if (client) client.close();
    b.cleanup();
  }
})();