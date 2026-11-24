/* ===== 过程胶片（Replay）=====
   把「这一轮到底做了什么」摊开在时间轴上。

   数据来自 GET /api/traces（src/trace-store.js 逐轮落的盘），前端只读。
   为什么要它：以前只觉得答案好或不好，中间的取舍、重试、失败全被吞掉。
   胶片按真实时间轴摆出工具序列（谁先谁后、各花多久、谁报错），
   让过程和结论一样可查——这也是「玻璃房交付」的那半间。

   设计约束：
   - 零依赖，不改任何视图文件；自带一个浮动入口，点开是右侧抽屉。
   - 只读：不提供任何「重放执行」的按钮，避免把回看变成误触。
   - 数据可能被 trace-store 截断（truncated），要如实标出来，不假装全量。
*/

import { getJSON } from '../api.js';   // 统一带 token，别用裸 fetch
import { state } from '../state.js';   // 当前会话 id 的权威来源

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);

const fmtDur = (ms) => {
  if (ms == null || isNaN(ms)) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
  return Math.floor(ms / 60000) + 'm' + Math.round((ms % 60000) / 1000) + 's';
};
const fmtTime = (t) => {
  if (!t) return '—';
  try {
    return new Date(t).toLocaleString('zh-CN', {
      hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch { return '—'; }
};

function statusColor(t) {
  if (t.isError) return '#c0504d';
  if (t.status === 'running') return '#c9a227';
  if (t.status === 'error' || t.status === 'failed') return '#c0504d';
  if (t.status === 'done' || t.status === 'ok' || t.status === 'success') return '#4a9e6f';
  return '#4a6a95';
}

function convIdNow() {
  try {
    if (state && state.currentConv) return state.currentConv;
    if (window.__novaConvId) return window.__novaConvId;
    const u = new URL(location.href);
    const q = u.searchParams.get('conv') || u.searchParams.get('convId');
    if (q) return q;
    const active = document.querySelector('[data-conv-id].active, .conv-item.active[data-id]');
    if (active) return active.getAttribute('data-conv-id') || active.getAttribute('data-id');
  } catch {}
  return '';
}

/* ---------- 抽屉骨架 ---------- */
let els = null;
function ensureDrawer() {
  if (els) return els;
  const wrap = document.createElement('div');
  wrap.className = 'nxreplay';
  wrap.innerHTML = `
    <div class="nxreplay-mask"></div>
    <aside class="nxreplay-panel" role="dialog" aria-label="过程胶片">
      <header class="nxreplay-head">
        <div class="nxreplay-title">过程胶片 <span class="nxreplay-sub">这一轮做了什么</span></div>
        <div class="nxreplay-acts">
          <button class="nxreplay-btn" data-act="refresh" title="重新拉取">刷新</button>
          <button class="nxreplay-btn" data-act="close" title="关闭">✕</button>
        </div>
      </header>
      <div class="nxreplay-body">
        <div class="nxreplay-list"><div class="nxreplay-empty">读取中…</div></div>
        <div class="nxreplay-detail"><div class="nxreplay-empty">选左边的一次运行</div></div>
      </div>
    </aside>`;
  document.body.appendChild(wrap);
  const q = (s) => wrap.querySelector(s);
  els = {
    wrap, list: q('.nxreplay-list'), detail: q('.nxreplay-detail'),
    mask: q('.nxreplay-mask'), panel: q('.nxreplay-panel'),
  };
  q('[data-act="close"]').addEventListener('click', closeReplay);
  q('.nxreplay-mask').addEventListener('click', closeReplay);
  q('[data-act="refresh"]').addEventListener('click', () => loadList(true));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.wrap.classList.contains('open')) closeReplay();
  });
  return els;
}

export function closeReplay() {
  if (els) els.wrap.classList.remove('open');
}

/* ---------- 列表 ---------- */
let cache = { convId: '', traces: [] };

async function loadList(force) {
  const convId = convIdNow();
  if (!force && cache.convId === convId && cache.traces.length) return renderList();
  cache = { convId, traces: [] };
  els.list.innerHTML = '<div class="nxreplay-empty">读取中…</div>';
  try {
    const j = await getJSON('/api/traces?convId=' + encodeURIComponent(convId));
    cache.traces = Array.isArray(j.traces) ? j.traces : [];
  } catch (e) {
    els.list.innerHTML = '<div class="nxreplay-empty">读取失败：' + esc(e.message) + '</div>';
    return;
  }
  renderList();
}

function renderList() {
  if (!cache.traces.length) {
    els.list.innerHTML = '<div class="nxreplay-empty">这个会话还没有胶片。<br>跑完一轮对话就会自动生成。</div>';
    return;
  }
  els.list.innerHTML = cache.traces.map((t, i) => {
    const dur = t.startedAt && t.endedAt ? t.endedAt - t.startedAt : null;
    return `<button class="nxreplay-item" data-run="${esc(t.runId || '')}">
      <div class="nxreplay-item-top">
        <span class="nxreplay-dot"></span>
        <span class="nxreplay-when">${esc(fmtTime(t.startedAt || t.endedAt))}</span>
        <span class="nxreplay-badge">${t.tools || 0} 个工具</span>
      </div>
      <div class="nxreplay-prompt">${esc(t.prompt || '(无提示词)')}</div>
      <div class="nxreplay-meta">${esc(t.model || '—')} · ${esc(fmtDur(dur))}</div>
    </button>`;
  }).join('');
  els.list.querySelectorAll('[data-run]').forEach((b) => {
    b.addEventListener('click', () => {
      els.list.querySelectorAll('.nxreplay-item').forEach((n) => n.classList.remove('active'));
      b.classList.add('active');
      openRun(b.getAttribute('data-run'));
    });
  });
  // 默认打开最近一次
  const first = els.list.querySelector('[data-run]');
  if (first) first.click();
}

/* ---------- 单次运行 ---------- */
async function openRun(runId) {
  const convId = cache.convId;
  els.detail.innerHTML = '<div class="nxreplay-empty">读取中…</div>';
  let tr = null;
  try {
    const j = await getJSON('/api/traces?convId=' + encodeURIComponent(convId) + '&runId=' + encodeURIComponent(runId));
    tr = (j && j.error) ? null : (j.trace || j);
  } catch (e) {
    els.detail.innerHTML = '<div class="nxreplay-empty">读取失败：' + esc(e.message) + '</div>';
    return;
  }
  if (!tr || !tr.runId) { els.detail.innerHTML = '<div class="nxreplay-empty">这条胶片读不出来。</div>'; return; }
  els.detail.innerHTML = renderRun(tr);
  bindRun(tr);
}

function renderRun(tr) {
  const tools = Array.isArray(tr.tools) ? tr.tools : [];
  const start = tr.startedAt || Date.now();
  const end = tr.endedAt || (tools.length ? (tools[tools.length - 1].at + (tools[tools.length - 1].durationMs || 0)) : start);
  const span = Math.max(end - start, 1);
  const total = tr.endedAt ? tr.endedAt - tr.startedAt : null;
  const errs = tools.filter((t) => t.isError).length;

  const bars = tools.map((t, i) => {
    const off = Math.max(0, Math.min(1, ((t.at || start) - start) / span));
    const w = Math.max(0.008, Math.min(1 - off, (t.durationMs || 0) / span));
    return `<div class="nxreplay-lane" data-i="${i}" title="${esc(t.tool)} ${esc(fmtDur(t.durationMs))}">
      <span class="nxreplay-lane-name">${esc(t.tool)}</span>
      <span class="nxreplay-track">
        <i class="nxreplay-bar" style="left:${(off * 100).toFixed(3)}%;width:${(w * 100).toFixed(3)}%;background:${statusColor(t)}"></i>
      </span>
      <span class="nxreplay-lane-dur">${esc(fmtDur(t.durationMs))}</span>
    </div>`;
  }).join('');

  const plan = (tr.plan || []).map((p) => {
    const st = String((p && (p.status || p.state)) || '').toLowerCase();
    const mark = st.includes('done') || st.includes('complet') ? '✓' : st.includes('progress') || st.includes('run') ? '▸' : '·';
    return `<li class="nxreplay-plan ${esc(st)}"><span>${mark}</span>${esc((p && (p.title || p.text || p.name)) || p)}</li>`;
  }).join('');

  const u = tr.usage || {};
  const usageLine = [
    u.totalTokens != null ? `${u.totalTokens} tok` : (u.outputTokens != null ? `${u.inputTokens || 0}→${u.outputTokens} tok` : ''),
    u.costCny != null ? `¥${Number(u.costCny).toFixed(4)}` : (u.cost != null ? `$${Number(u.cost).toFixed(4)}` : ''),
    u.model || tr.model || '',
  ].filter(Boolean).join(' · ');

  return `
  <div class="nxreplay-run">
    <div class="nxreplay-runhead">
      <div class="nxreplay-when">${esc(fmtTime(tr.startedAt))} → ${esc(fmtTime(tr.endedAt))}</div>
      <div class="nxreplay-stats">
        <span>总时长 <b>${esc(fmtDur(total))}</b></span>
        <span>工具 <b>${tools.length}</b></span>
        ${errs ? `<span class="bad">失败 <b>${errs}</b></span>` : ''}
        ${tr.truncated ? '<span class="warn">已截断</span>' : ''}
      </div>
      ${usageLine ? `<div class="nxreplay-meta">${esc(usageLine)}</div>` : ''}
      ${tr.prompt ? `<div class="nxreplay-quote">${esc(tr.prompt)}</div>` : ''}
    </div>
    ${plan ? `<div class="nxreplay-sec">计划</div><ol class="nxreplay-plans">${plan}</ol>` : ''}
    <div class="nxreplay-sec">工具时间轴 <span class="nxreplay-hint">点一条看参数与结果</span></div>
    <div class="nxreplay-timeline">${bars || '<div class="nxreplay-empty">这一轮没有工具调用</div>'}</div>
    ${tr.verdict ? `<div class="nxreplay-sec">收尾判定</div><div class="nxreplay-verdict">${esc(typeof tr.verdict === 'string' ? tr.verdict : JSON.stringify(tr.verdict))}</div>` : ''}
    <div class="nxreplay-detail-slot"></div>
  </div>`;
}

function bindRun(tr) {
  const tools = tr.tools || [];
  const slot = els.detail.querySelector('.nxreplay-detail-slot');
  els.detail.querySelectorAll('[data-i]').forEach((lane) => {
    lane.addEventListener('click', () => {
      const t = tools[Number(lane.getAttribute('data-i'))];
      if (!t) return;
      els.detail.querySelectorAll('.nxreplay-lane').forEach((n) => n.classList.remove('active'));
      lane.classList.add('active');
      slot.innerHTML = `
        <div class="nxreplay-card">
          <div class="nxreplay-card-t">${esc(t.tool)} <span class="nxreplay-card-d" style="color:${statusColor(t)}">${esc(fmtDur(t.durationMs))} · ${esc(t.status || '—')}</span></div>
          <div class="nxreplay-kv"><b>参数</b><pre>${esc(t.args || '—')}</pre></div>
          <div class="nxreplay-kv"><b>结果</b><pre>${esc(t.result || '—')}</pre></div>
        </div>`;
    });
  });
}

/* ---------- 入口 ---------- */
export async function openReplay(convId) {
  ensureDrawer();
  if (convId) cache.convId = convId;
  els.wrap.classList.add('open');
  await loadList(true);
}

function mountEntry() {
  if (document.querySelector('.nxreplay-fab')) return;
  const b = document.createElement('button');
  b.className = 'nxreplay-fab';
  b.type = 'button';
  b.title = '过程胶片：这一轮做了什么';
  b.innerHTML = '🎞<span>胶片</span>';
  b.addEventListener('click', () => openReplay());
  document.body.appendChild(b);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountEntry);
else mountEntry();

window.__novaReplay = { open: openReplay, close: closeReplay };
