/* ===== 用量 / 成本 =====
 * 数据源：GET /api/usage/summary（since/totals/byDay/byModel）+ GET /api/gateway/usage（成本）
 * 验收口径（docs/plan-gap-closing.md #1）：页面数字与 /api/usage/summary 同字段一致；
 * 7/30 天切换正确；没有数据时显示"还没有用量记录"，不显示 0。
 */
import { esc } from '../utils.js';
import { api } from '../api.js';

let span = 7;
let last = null;

const num = (x) => (Number(x) || 0).toLocaleString('en-US');
const kk = (x) => {
  const v = Number(x) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
  return String(v);
};
const secs = (ms) => {
  const s = Math.round((Number(ms) || 0) / 1000);
  return s >= 60 ? Math.floor(s / 60) + 'm' + (s % 60) + 's' : s + 's';
};

export async function loadUsage() {
  const box = document.getElementById('usageList');
  if (!box) return;
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const [sum, gw] = await Promise.all([
      api.usageSummary(),
      api.gatewayUsage().catch(() => null),
    ]);
    last = { sum, gw };
    renderUsage();
  } catch (e) {
    box.innerHTML = '<div class="empty">用量加载失败：' + esc(e && e.message ? e.message : e) + '</div>';
  }
}

export function renderUsage() {
  const box = document.getElementById('usageList');
  if (!box || !last) return;
  const sum = last.sum || {};
  const t = sum.totals || {};
  const days = (sum.byDay || []).slice(-span);
  const models = sum.byModel || [];
  const cost = last.gw && last.gw.total ? last.gw.total.cost : 0;
  // 前缀缓存命中率：输入 token 里有多少是缓存命中（约 1/10 计价）。
  // 这是"上下文到底贵不贵"的唯一诚实指标——之前外壳没透传，永远显示 0。
  // 聚合层字段名是 cached（event-bus），事件层是 cachedTokens（adapter）——两种都认
  const cachedTok = Number(t.cached != null ? t.cached : t.cachedTokens) || 0;
  const hit = t.in ? ((cachedTok / t.in) * 100).toFixed(0) + '%' : '—';

  if (!t.calls) {
    box.innerHTML = '<div class="empty"><span class="eico">📊</span>还没有用量记录（跑几轮对话再回来看）</div>';
    return;
  }

  const max = Math.max(1, ...days.map((d) => Number(d.total) || 0));
  const bar = (d) => {
    const w = Math.max(1, Math.round(((Number(d.total) || 0) / max) * 100));
    return `<div class="us-day">
      <span class="us-date">${esc(d.date)}</span>
      <span class="us-bar"><i style="width:${w}%"></i></span>
      <span class="us-num">${kk(d.total)}</span>
    </div>`;
  };
  const head = `<div class="us-head">
      <button class="newbtn${span === 7 ? ' on' : ''}" data-span="7">近 7 天</button>
      <button class="newbtn${span === 30 ? ' on' : ''}" data-span="30">近 30 天</button>
      <span class="us-since">统计起点 ${esc(new Date(sum.since || Date.now()).toLocaleDateString())}</span>
    </div>`;
  const cards = `<div class="us-cards">
      <div class="us-card"><b>${num(t.calls)}</b><span>调用次数</span></div>
      <div class="us-card"><b>${kk(t.in)}</b><span>输入 token</span></div>
      <div class="us-card"><b>${kk(t.out)}</b><span>输出 token</span></div>
      <div class="us-card"><b>${secs(t.avgLatencyMs)}</b><span>平均耗时</span></div>
      <div class="us-card"><b>${hit}</b><span>缓存命中率</span></div>
      <div class="us-card"><b>${cost ? '¥' + cost.toFixed(2) : '—'}</b><span>实际成本</span></div>
    </div>`;
  const byDay = days.length
    ? days.map(bar).join('')
    : '<div class="empty">这段时间没有调用</div>';
  const byModel = models.length
    ? models.map((m) => `<div class="us-day">
        <span class="us-date">${esc(m.model || '未知模型')}</span>
        <span class="us-bar"><i style="width:${Math.max(1, Math.round(((Number(m.total) || 0) / Math.max(1, ...models.map((x) => Number(x.total) || 0))) * 100))}%"></i></span>
        <span class="us-num">${kk(m.total)} · ${num(m.calls)} 次</span>
      </div>`).join('')
    : '';

  box.innerHTML = `${head}${cards}
    <div class="us-sec"><h3>按天</h3>${byDay}</div>
    ${byModel ? `<div class="us-sec"><h3>按模型</h3>${byModel}</div>` : ''}
    ${t.estimatedCalls ? `<div class="us-note">其中 ${num(t.estimatedCalls)} 次为估算 token（上游没回 usage）</div>` : ''}`;

  box.querySelectorAll('[data-span]').forEach((b) => {
    b.onclick = () => { span = Number(b.dataset.span) || 7; renderUsage(); };
  });
}
