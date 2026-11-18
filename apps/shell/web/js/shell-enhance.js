/* ============================================================
   Nova 工作台增强层（纯前端，零侵入）
   - 全局命令面板（Ctrl/Cmd + K）
   - 顶栏面包屑 / 状态 / 主题 / 上下文检查器
   - 会话筛选、composer pill、上下文用量环、最近活动
   不修改任何既有模块，不覆盖已有事件，不请求敏感数据。
   ============================================================ */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN = window.NOVA_TOKEN || '';
  const VIEW_NAMES = {
    Chat: '会话', Tasks: '任务中心', Files: '文件', Skills: '技能', Mcp: 'MCP 服务',
    Apps: '应用', Settings: '设置', Memory: '记忆 / 检索', Library: '书架', Term: '终端'
  };

  /* ---------- 真实后端数据：所有数字都来自 /api/insights 与 /api/commands ----------
     事件流里的 usage 是内核 AgentRunLoop 的真实计数；没有记录就显示「—」，
     绝不按文本长度推算，也不写死窗口大小。 */
  let INSIGHTS = null;
  let SERVER_COMMANDS = [];
  let insightsConv = undefined;
  function currentConvId() {
    const st = window.__novaState;
    return (st && st.currentConv) || null;
  }
  async function apiGet(url) {
    const r = await fetch(url, { headers: { 'x-nova-token': TOKEN } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  async function apiPost(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'x-nova-token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  async function loadInsights() {
    const cid = currentConvId();
    if (cid !== insightsConv) { INSIGHTS = null; insightsConv = cid; renderInsights(); }
    try {
      INSIGHTS = await apiGet('/api/insights' + (cid ? '?convId=' + encodeURIComponent(cid) : ''));
      renderInsights(); refreshActivity();
    } catch (e) { /* 取不到就保留「暂无」，不伪造数据 */ }
  }
  async function loadCommands() {
    try { const r = await apiGet('/api/commands'); SERVER_COMMANDS = r.commands || []; }
    catch (e) { SERVER_COMMANDS = []; }
  }
  function toast(msg, isErr) {
    let el = $('nxToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'nxToast';
      el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:9999;max-width:440px;padding:12px 16px;border-radius:10px;border:1px solid #2a3a55;background:#101a2b;color:#e6edf7;font:13px/1.5 system-ui;box-shadow:0 8px 30px rgba(0,0,0,.38)';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.borderColor = isErr ? '#ef4444' : '#2a3a55';
    clearTimeout(el._t);
    el._t = setTimeout(() => { try { el.remove(); } catch (_) {} }, 4500);
  }
  async function runServerCommand(c) {
    try {
      const r = await apiPost('/api/commands/run', { id: c.id, convId: currentConvId() });
      if (!r.ok) { toast(c.name + '：' + (r.error || '失败'), true); return; }
      toast(c.name + '：' + (r.message || '完成'));
      const data = r.data || {};
      if (data.filename && data.content) {
        const blob = new Blob([data.content], { type: data.format === 'json' ? 'application/json' : 'text/markdown' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = data.filename; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      }
      if (r.reload) setTimeout(() => location.reload(), 600);
      loadInsights();
    } catch (e) { toast(c.name + '：' + e.message, true); }
  }
  function renderInsights() {
    const d = INSIGHTS;
    const has = !!(d && d.hasRealUsage);
    const pct = has && d.contextPct !== null && d.contextPct !== undefined ? d.contextPct : null;
    setText('nxCtxVal', pct === null ? '—' : pct + '%');
    setText('nxRingVal', pct === null ? '—' : pct);
    const ringBox = document.querySelector('.nx-ring-big');
    if (ringBox) ringBox.classList.toggle('empty', pct === null);
    // 没有真实用量时不要画一个空圆环配一个破折号，写清楚状态
    setText('nxRingBigVal', pct === null ? '未统计' : pct + '%');
    // 每轮都显示缓存命中率：这是输入单价的关键——命中 90% 意味着输入按一折计价
    const _u = (has && d.usage) || {};
    const _cached = Number(_u.cachedTokens ?? _u.cached) || 0;
    const _hit = _u.inTokens ? Math.round((_cached / _u.inTokens) * 100) : null;
    setText('nxInsTokens', has
      ? ('in ' + d.usage.inTokens.toLocaleString() + ' / out ' + d.usage.outTokens.toLocaleString() + ' tokens'
         + (_hit === null ? ' · 真实用量' : ' · 缓存命中 ' + _hit + '%'))
      : '暂无真实用量记录');
    const bar = $('nxCtxBar'); if (bar) bar.style.width = (pct === null ? 0 : pct) + '%';
    const fg = $('nxRingFg'); if (fg) fg.style.strokeDashoffset = String(94.2478 * (1 - (pct || 0) / 100));
    const big = $('nxRingBigFg'); if (big) big.style.strokeDashoffset = String(207.345 * (1 - (pct || 0) / 100));
    if (d) {
      setText('nxInsMsgs', d.messageCount);
      setText('nxInsStatus', d.status || '—');
      setText('nxInsModel', d.model || '—');
      setText('nxActCount', d.activity ? d.activity.length : 0);
    } else {
      setText('nxInsMsgs', '—'); setText('nxInsStatus', '—'); setText('nxInsModel', '—');
    }
  }

  function init() {
    bindTopbar();
    bindInspector();
    bindConvFilter();
    bindPills();
    bindPalette();
    bindDrawer();
    observeAll();
    loadWorkspace();
    loadCommands();
    loadInsights();
    setInterval(loadInsights, 15000);
    refresh();
  }

  /* ---------- 窄屏会话抽屉 ----------
     ≤900px 时会话面板是覆盖式抽屉，默认收起；跨断点切换时同步默认状态，
     避免从桌面缩到窄屏后抽屉压住对话区。panel-hidden 由 #btnSide 切换。 */
  function bindDrawer() {
    const scrim = $('nxScrim');
    // 只处理窄屏抽屉；桌面端遮罩是给检查器浮层用的，不能顺手把侧栏关掉
    if (scrim) scrim.onclick = () => {
      if (window.innerWidth > 900) return;
      document.body.classList.add('panel-hidden');
    };
    // 模型/群聊弹层打开时：收起窄屏抽屉 + 关掉抽屉遮罩。
    // 遮罩 z-index 140 > 弹层（这里之前是 50），窄屏下会把弹层整个罩住，
    // 用户每一下都点在遮罩上 —— 表现就是"选择模型点不开"。
    const sheet = $('sheet');
    if (sheet) {
      const sync = () => {
        const open = sheet.classList.contains('show');
        document.body.classList.toggle('sheet-open', open);
        if (open && window.innerWidth <= 900) document.body.classList.add('panel-hidden');
      };
      new MutationObserver(sync).observe(sheet, { attributes: true, attributeFilter: ['class'] });
      sync();
    }
    let narrow = window.innerWidth <= 900;
    window.addEventListener('resize', () => {
      const now = window.innerWidth <= 900;
      if (now === narrow) return;
      narrow = now;
      document.body.classList.toggle('panel-hidden', now);
    });
    document.addEventListener('click', (e) => {
      const item = e.target && e.target.closest && e.target.closest('#convList .convitem');
      if (item && window.innerWidth <= 900) document.body.classList.add('panel-hidden');
    }, true);
  }

  /* ---------- 顶栏 ---------- */
  function bindTopbar() {
    const themeBtn = $('nxThemeBtn');
    if (themeBtn) {
      // 默认浅色；两个 key 都写，兼容设置页与旧版本
      const saved = localStorage.getItem('nova-theme') || 'light';
      document.documentElement.setAttribute('data-theme', saved);
      themeBtn.onclick = () => {
        const cur = document.documentElement.getAttribute('data-theme');
        const next = cur === 'light' ? 'dark-blue' : 'light';
        document.documentElement.setAttribute('data-theme', next);
        try { localStorage.setItem('nova-theme', next); } catch {}
      };
    }

    const insBtn = $('nxInspectorBtn');
    if (insBtn) insBtn.onclick = () => {
      const open = document.body.classList.toggle('ins-open');
      insBtn.classList.toggle('on', open);
    };
    const insClose = $('nxInsClose');
    if (insClose) insClose.onclick = () => {
      document.body.classList.remove('ins-open');
      if (insBtn) insBtn.classList.remove('on');
    };
    // 点遮罩关掉浮层检查器
    const insScrim = $('nxScrim');
    if (insScrim) insScrim.addEventListener('click', () => {
      if (document.body.classList.contains('ins-open')) {
        document.body.classList.remove('ins-open');
        if (insBtn) insBtn.classList.remove('on');
      }
    });

    const setBtn = $('nxSettingsBtn');
    if (setBtn) setBtn.onclick = () => clickTab('Settings');

    const searchBtn = $('nxSearchBtn');
    if (searchBtn) searchBtn.onclick = openPalette;
  }

  function clickTab(v) {
    const tab = $('tab' + v);
    if (tab) tab.click();
  }

  /* ---------- 右侧检查器快捷跳转 ---------- */
  function bindInspector() {
    document.querySelectorAll('.nx-ins-quick [data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-jump');
        if (v === 'Term') {
          const t = $('btnTermToggle') || $('tabTerm');
          if (t) t.click();
        } else {
          clickTab(v);
        }
      });
    });
  }

  /* ---------- 会话筛选 ---------- */
  function bindConvFilter() {
    const input = $('nxConvSearch');
    if (!input) return;
    input.addEventListener('input', () => {
      const kw = input.value.trim().toLowerCase();
      document.querySelectorAll('#convList .convitem').forEach((item) => {
        item.style.display = !kw || (item.textContent || '').toLowerCase().includes(kw) ? '' : 'none';
      });
    });
  }

  /* ---------- composer pill ---------- */
  function bindPills() {
    const model = $('nxPillModel');
    if (model) model.onclick = () => { const s = $('modelSel'); if (s) s.click(); };
    const exec = $('nxPillExec');
    if (exec) exec.onclick = () => {
      clickTab('Settings');
      setTimeout(() => {
        const item = document.querySelector('#settingsMenu [data-page="agents"]');
        if (item) item.click();
      }, 60);
    };
    const term = $('nxPillTerm');
    if (term) term.onclick = () => { const t = $('btnTermToggle'); if (t) t.click(); };
  }

  /* ---------- 命令面板 ---------- */
  const COMMANDS = [
    { name: '会话', desc: '回到对话主视图', kind: '视图', kw: 'chat 会话 对话', run: () => clickTab('Chat') },
    { name: '任务中心', desc: '后台任务与长跑任务', kind: '视图', kw: 'tasks 任务', run: () => clickTab('Tasks') },
    { name: '文件', desc: '浏览工作区文件', kind: '视图', kw: 'files 文件', run: () => clickTab('Files') },
    { name: '技能', desc: '快捷指令与技能列表', kind: '视图', kw: 'skills 技能 指令', run: () => clickTab('Skills') },
    { name: 'MCP 服务', desc: '查看已接入的 MCP 服务', kind: '视图', kw: 'mcp 服务', run: () => clickTab('Mcp') },
    { name: '应用', desc: '外挂应用中心', kind: '视图', kw: 'apps 应用', run: () => clickTab('Apps') },
    { name: '设置', desc: '模型 / Agent / 审批 / 定时任务', kind: '视图', kw: 'settings 设置 配置', run: () => clickTab('Settings') },
    { name: '新建会话', desc: '开一个干净的上下文', kind: '动作', kw: 'new 新建 会话', run: () => { const b = $('newConv') || $('btnNew'); if (b) b.click(); } },
    { name: '打开终端', desc: '在页面内执行命令', kind: '动作', kw: 'terminal 终端 shell', run: () => { const t = $('btnTermToggle'); if (t) t.click(); } },
    { name: '通知', desc: '查看系统与任务通知', kind: '动作', kw: 'notif 通知 消息', run: () => { const b = $('btnNotif'); if (b) b.click(); } },
    { name: '运行中任务', desc: '查看正在执行的任务', kind: '动作', kw: 'running 运行 进行中', run: () => { const b = $('btnRunning'); if (b) b.click(); } }
  ];
  let palItems = [];
  let palSel = 0;

  function allCommands() {
    const extra = [];
    document.querySelectorAll('#convList .convitem').forEach((el, i) => {
      const title = (el.textContent || '').trim().split('\n')[0].trim().slice(0, 42);
      if (!title || i > 40) return;
      extra.push({
        name: title, desc: '切换到该会话', kind: '会话', kw: title,
        run: () => el.click()
      });
    });
    const server = SERVER_COMMANDS.map(c => ({
      name: c.name, desc: c.desc || '', kind: c.kind || '后端', kw: c.kw || '',
      run: () => runServerCommand(c),
    }));
    return COMMANDS.concat(server, extra);
  }

  function renderPalette(kw) {
    const list = $('nxPalList');
    if (!list) return;
    const q = (kw || '').trim().toLowerCase();
    palItems = allCommands().filter((c) => !q || (c.name + ' ' + c.desc + ' ' + c.kw).toLowerCase().includes(q));
    palSel = 0;
    list.innerHTML = '';
    if (!palItems.length) {
      list.innerHTML = '<div class="nx-ins-empty">没有匹配的视图或动作</div>';
      return;
    }
    palItems.slice(0, 30).forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'nx-pal-item' + (i === 0 ? ' sel' : '');
      const icon = document.createElement('span');
      icon.className = 'nx-pal-ico';
      icon.textContent = c.kind === '视图' ? '▦' : c.kind === '会话' ? '≡' : '↗';
      const txt = document.createElement('span');
      txt.className = 'nx-pal-txt';
      const b = document.createElement('b');
      b.textContent = c.name;
      const s = document.createElement('span');
      s.textContent = c.desc;
      txt.appendChild(b); txt.appendChild(s);
      const kind = document.createElement('span');
      kind.className = 'nx-pal-kind';
      kind.textContent = c.kind;
      row.appendChild(icon); row.appendChild(txt); row.appendChild(kind);
      row.addEventListener('mouseenter', () => setPalSel(i));
      row.addEventListener('click', () => runPalette(i));
      list.appendChild(row);
    });
  }

  function setPalSel(i) {
    const rows = document.querySelectorAll('#nxPalList .nx-pal-item');
    if (!rows.length) return;
    palSel = (i + rows.length) % rows.length;
    rows.forEach((r, n) => r.classList.toggle('sel', n === palSel));
    rows[palSel].scrollIntoView({ block: 'nearest' });
  }

  function runPalette(i) {
    const c = palItems[i];
    closePalette();
    if (c) setTimeout(() => { try { c.run(); } catch (_) {} }, 0);
  }

  function openPalette() {
    const p = $('nxPalette');
    const input = $('nxPalInput');
    if (!p || !input) return;
    p.classList.add('open');
    p.setAttribute('aria-hidden', 'false');
    input.value = '';
    renderPalette('');
    setTimeout(() => input.focus(), 0);
  }

  function closePalette() {
    const p = $('nxPalette');
    if (!p) return;
    p.classList.remove('open');
    p.setAttribute('aria-hidden', 'true');
  }

  function bindPalette() {
    const p = $('nxPalette');
    const input = $('nxPalInput');
    if (!p || !input) return;
    input.addEventListener('input', () => renderPalette(input.value));
    p.addEventListener('click', (e) => { if (e.target === p) closePalette(); });
    document.addEventListener('keydown', (e) => {
      const open = p.classList.contains('open');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        open ? closePalette() : openPalette();
        return;
      }
      if (!open) return;
      if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); setPalSel(palSel + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setPalSel(palSel - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); runPalette(palSel); }
    });
  }

  /* ---------- 数据刷新 ---------- */
  function convTitle() {
    const active = document.querySelector('#convList .convitem.active');
    const raw = active ? (active.textContent || '').trim().split('\n')[0].trim() : '';
    return raw || '未命名会话';
  }

  function modelName() {
    const el = $('selName');
    const t = el ? (el.textContent || '').trim() : '';
    return (t && t !== '选择模型') ? t : '—';
  }

  function setText(id, val) {
    const el = $(id);
    if (el && el.textContent !== String(val)) el.textContent = String(val);
  }

  function currentViewName() {
    const v = document.querySelector('.main > .view.active');
    if (!v) return '会话';
    const key = (v.id || '').replace(/^view/, '');
    return VIEW_NAMES[key] || key || '会话';
  }

  function refresh() {
    const title = convTitle();
    const model = modelName();
    setText('nxCrumbView', currentViewName());
    setText('nxCrumbLeaf', title);
    setText('nxChTitle', title);
    setText('nxInsTitle', title);
    setText('nxInsModel', model);
    setText('nxPillModelName', model === '—' ? '选择模型' : model);

    const msgs = document.querySelectorAll('#msgs .msg');

    const stat = $('stat');
    const status = stat ? (stat.textContent || '').trim() : '空闲';
    const badge = $('nxAgentBadge');
    if (badge) {
      badge.classList.toggle('busy', /执行|运行|思考|生成/.test(status));
      badge.classList.toggle('err', /断开|失败|错误/.test(status));
    }
    const dot = $('dot');
    setText('nxChId', dot && dot.classList.contains('live') ? 'LIVE' : '—');

    renderInsights();
    refreshActivity();
  }

  function refreshActivity() {
    const list = $('nxActList');
    if (!list) return;
    const items = (INSIGHTS && INSIGHTS.activity) || [];
    setText('nxActCount', items.length);
    if (!items.length) {
      list.innerHTML = '<div class="nx-ins-empty">' + (INSIGHTS ? '暂无工具调用' : '读取事件流中…') + '</div>';
      return;
    }
    list.innerHTML = '';
    items.forEach((a) => {
      const row = document.createElement('div');
      row.className = 'nx-act-item';
      const i = document.createElement('i');
      const s = document.createElement('span');
      const meta = [];
      if (a.status) meta.push(a.status);
      if (a.durationMs !== null && a.durationMs !== undefined) meta.push(a.durationMs + 'ms');
      s.textContent = (a.name || a.type || '事件') + (meta.length ? ' · ' + meta.join(' · ') : '');
      s.title = a.at ? new Date(a.at).toLocaleString() : '';
      row.appendChild(i); row.appendChild(s);
      list.appendChild(row);
    });
  }

  /* ---------- 工作区路径 ---------- */
  async function loadWorkspace() {
    if (!TOKEN) return;
    try {
      const res = await fetch('/api/projects', { headers: { 'x-nova-token': TOKEN } });
      if (!res.ok) return;
      const data = await res.json();
      let path = '';
      let name = '';
      if (data && typeof data === 'object') {
        const cur = data.current || data.project || null;
        if (cur && typeof cur === 'object') {
          path = cur.path || cur.dir || cur.root || '';
          name = cur.name || cur.title || '';
        } else if (typeof cur === 'string') {
          path = cur;
        } else if (Array.isArray(data.projects) && data.projects.length) {
          const p = data.projects[0];
          path = p.path || p.dir || '';
          name = p.name || '';
        }
      }
      if (path) {
        setText('nxWsPath', path);
        setText('nxInsWs', path);
        const el = $('nxWsPath'); if (el) el.title = path;
        if (name) setText('nxWsName', name);
      }
    } catch (_) { /* 工作区信息是装饰，取不到就保持占位 */ }
  }

  /* ---------- 变更观察 ---------- */
  let timer = null;
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(refresh, 180);
  }

  function observeAll() {
    const mo = new MutationObserver(schedule);
    const msgs = $('msgs');
    if (msgs) mo.observe(msgs, { childList: true, subtree: true, characterData: true });
    const conv = $('convList');
    if (conv) mo.observe(conv, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    const stat = $('stat');
    if (stat) mo.observe(stat, { childList: true, characterData: true, subtree: true });
    const sel = $('selName');
    if (sel) mo.observe(sel, { childList: true, characterData: true, subtree: true });
    document.querySelectorAll('.main > .view').forEach((v) => {
      mo.observe(v, { attributes: true, attributeFilter: ['class'] });
    });
    /* 会话列表渲染完 / 切换会话后立刻补一次 insights。
       首屏时 currentConvId() 还没就绪，检查器会停在「0 / — / 0」，
       原来只能等 15s 的轮询自愈 —— 每次刷新都有 15 秒错误数据。 */
    if (conv) {
      let tick = null;
      const moConv = new MutationObserver(() => {
        if (tick) return;
        tick = setTimeout(() => {
          tick = null;
          const cid = currentConvId();
          if (cid && cid !== insightsConv) loadInsights();
        }, 300);
      });
      moConv.observe(conv, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    // 会话筛选框输入是本地行为，不需要刷新全局数据
    window.addEventListener('resize', schedule);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
