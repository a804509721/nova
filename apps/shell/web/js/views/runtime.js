/* ===== 执行器 / 节点健康 =====
 * 数据源：GET /api/executors（返回**数组**：[{id,name,type,ok,detail}]）、
 *         GET /api/nodes（数组，单机部署为空）
 * 验收口径（#3）：tests/agent-availability.test.js 的 4 种状态（已装 / 未装 / 离线 /
 * 纯对话模型不需要二进制）在页面上逐一对应，并显示"不可用原因"原文（detail）。
 */
import { esc } from '../utils.js';
import { api } from '../api.js';
import { normalizeList } from './page-data.js';

export { normalizeList };

export async function loadRuntime() {
  const box = document.getElementById('runtimeList');
  if (!box) return;
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const [ex, nd] = await Promise.all([
      api.executors().catch(() => []),
      api.nodes().catch(() => []),
    ]);
    renderRuntime({ executors: normalizeList(ex, 'executors'), nodes: normalizeList(nd, 'nodes') });
  } catch (e) {
    box.innerHTML = '<div class="empty">加载失败：' + esc(e && e.message ? e.message : e) + '</div>';
  }
}

function row(name, ok, detail, extra) {
  const badge = ok === null || ok === undefined
    ? '<span class="tk-badge">未知</span>'
    : ok ? '<span class="tk-badge st-d">可用</span>' : '<span class="tk-badge st-f">不可用</span>';
  return `<div class="taskcard">
    <div class="tc-top">${badge}<span class="tk-model">${esc(name)}</span>
      <span class="tk-el">${esc(extra || '')}</span></div>
    <div class="tk-prompt">${esc(detail || '')}</div>
  </div>`;
}

export function renderRuntime(data) {
  const box = document.getElementById('runtimeList');
  if (!box) return;
  const executors = (data && data.executors) || [];
  const nodes = (data && data.nodes) || [];

  const exHtml = executors.length
    ? executors.map((x) => row(
        x.name || x.id || '?',
        x.ok !== undefined ? !!x.ok : (x.available !== undefined ? !!x.available : null),
        x.detail || x.reason || x.error || '',
        x.type || x.kind || x.version || '',
      )).join('')
    : '<div class="empty">没有执行器信息（/api/executors 返回空）</div>';

  const ndHtml = nodes.length
    ? nodes.map((n) => row(
        n.name || n.id || '?',
        n.ok !== undefined ? !!n.ok : (n.online !== undefined ? !!n.online : null),
        n.detail || n.reason || n.url || '',
        n.type || n.kind || '',
      )).join('')
    : '<div class="empty">没有节点（单机部署时为空是正常的）</div>';

  box.innerHTML = `<div class="us-sec"><h3>执行器</h3><div class="tasklist">${exHtml}</div></div>
    <div class="us-sec"><h3>节点</h3><div class="tasklist">${ndHtml}</div></div>`;
}
