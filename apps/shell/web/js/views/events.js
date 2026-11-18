/* ===== 事件 / 审计 =====
 * 数据源：GET /api/events?limit=&type=（events.jsonl 的读取层，已存在）
 * 验收口径（#2）：可翻页、按 type / convId 过滤；每行显示工具耗时。
 */
import { esc, fmtTime } from '../utils.js';
import { api } from '../api.js';

const TYPES = ['', 'tool_call', 'tool_result', 'usage', 'message'];
const TYPE_LABEL = {
  tool_call: '工具调用', tool_result: '工具返回', usage: '用量',
  message: '消息', run_start: '开跑', run_done: '收尾', approval: '审批',
};

let filter = '';
let limit = 200;
let rows = [];

export async function loadEvents() {
  const box = document.getElementById('eventList');
  if (!box) return;
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const r = await api.events('', { limit, type: filter || undefined });
    rows = (r && r.events) || [];
    renderEvents();
  } catch (e) {
    box.innerHTML = '<div class="empty">事件加载失败：' + esc(e && e.message ? e.message : e) + '</div>';
  }
}

export function renderEvents() {
  const box = document.getElementById('eventList');
  if (!box) return;
  const tabs = `<div class="us-head">${TYPES.map((t) =>
    `<button class="newbtn${filter === t ? ' on' : ''}" data-type="${t}">${t ? (TYPE_LABEL[t] || t) : '全部'}</button>`
  ).join('')}<span class="us-since">${rows.length} 条（最多 ${limit}）</span></div>`;
  if (!rows.length) {
    box.innerHTML = tabs + '<div class="empty"><span class="eico">🗂</span>没有符合条件的事件</div>';
    return;
  }
  const list = rows.map((e) => {
    const d = e.data || {};
    const tool = d.tool ? esc(d.tool) : '';
    const dur = d.durationMs != null ? d.durationMs + 'ms' : '';
    const tok = d.totalTokens ? (d.totalTokens / 1000).toFixed(1) + 'k tok' : '';
    const model = d.model ? esc(d.model) : '';
    const detail = [tool, dur, tok, model].filter(Boolean).join(' · ');
    return `<div class="taskcard ev-row">
      <div class="tc-top">
        <span class="tk-badge">${esc(TYPE_LABEL[e.type] || e.type)}</span>
        <span class="tk-model">${esc((e.convId || '').slice(0, 8))}</span>
        <span class="tk-el">${detail}</span>
        <span class="tk-time">${fmtTime(e.at)}</span>
      </div>
    </div>`;
  }).join('');
  box.innerHTML = tabs + `<div class="tasklist">${list}</div>`
    + (rows.length >= limit ? `<div class="us-note"><button class="newbtn" id="evMore">再加载 ${limit} 条</button></div>` : '');

  box.querySelectorAll('[data-type]').forEach((b) => {
    b.onclick = () => { filter = b.dataset.type; loadEvents(); };
  });
  const more = document.getElementById('evMore');
  if (more) more.onclick = () => { limit += 200; loadEvents(); };
}
