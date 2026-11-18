/* ===== 渠道 / 集成 =====
 * 数据源（全部已存在，无需改后端）：
 *   GET /api/conversations        —— 按 channel 字段分组，得到"某渠道有多少会话、最后一次活动"
 *   GET /api/gateway/config       —— 模型网关：是否启用、模型数、密钥是否配置
 *   POST /api/gateway/test        —— 用第一个可对话模型发一次 ping，返回耗时/失败原因
 * 验收口径（#4）：渠道状态一眼可见；点「连通测试」有结果。
 */
import { esc, fmtTime } from '../utils.js';
import { api } from '../api.js';
import { groupChannels } from './page-data.js';

export { groupChannels };

const CH_LABEL = { weixin: '微信（iLink Bot）', telegram: 'Telegram', discord: 'Discord', slack: 'Slack' };

export async function loadChannels() {
  const box = document.getElementById('channelList');
  if (!box) return;
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const [convs, cfg] = await Promise.all([
      api.conversations().catch(() => []),
      api.gatewayConfig().catch(() => null),
    ]);
    renderChannels(convs || [], cfg);
  } catch (e) {
    box.innerHTML = '<div class="empty">加载失败：' + esc(e && e.message ? e.message : e) + '</div>';
  }
}

export function renderChannels(convs, cfg) {
  const box = document.getElementById('channelList');
  if (!box) return;
  const groups = groupChannels(convs);
  const chKeys = Object.keys(groups).sort((a, b) => (a === 'web' ? -1 : b === 'web' ? 1 : 0));
  const chHtml = chKeys.length ? chKeys.map((k) => {
    const g = groups[k];
    const ok = g.last ? null : false;
    const badge = k === 'web'
      ? '<span class="tk-badge">内置</span>'
      : (g.last ? '<span class="tk-badge st-d">有活动</span>' : '<span class="tk-badge st-f">未接入</span>');
    return `<div class="taskcard">
      <div class="tc-top">${badge}<span class="tk-model">${esc(CH_LABEL[k] || k)}</span>
        <span class="tk-el">${g.n} 个会话${g.running ? ' · ' + g.running + ' 个在跑' : ''}</span>
        <span class="tk-time">${g.last ? fmtTime(g.last) : '—'}</span></div>
    </div>`;
  }).join('') : '<div class="empty">还没有任何会话</div>';

  const models = (cfg && (cfg.models || cfg.list)) || [];
  const enabled = cfg && (cfg.enabled !== undefined ? !!cfg.enabled : true);
  const gwHtml = `<div class="taskcard">
    <div class="tc-top">${enabled ? '<span class="tk-badge st-d">已启用</span>' : '<span class="tk-badge st-f">未启用</span>'}
      <span class="tk-model">模型网关</span>
      <span class="tk-el">${models.length} 个模型</span>
      <span class="tk-time"><button class="newbtn" id="gwTest">连通测试</button></span></div>
    <div class="tk-prompt" id="gwResult">点「连通测试」用第一个对话模型发一次 ping</div>
  </div>`;

  box.innerHTML = `<div class="us-sec"><h3>聊天渠道</h3><div class="tasklist">${chHtml}</div></div>
    <div class="us-sec"><h3>模型网关</h3><div class="tasklist">${gwHtml}</div></div>`;

  const btn = document.getElementById('gwTest');
  const out = document.getElementById('gwResult');
  if (btn && out) {
    btn.onclick = async () => {
      const m = models.find((x) => x.canChat !== false && (x.type === 'openai' || x.type === 'nova-kernel')) || models[0];
      if (!m) { out.textContent = '没有可用模型'; return; }
      btn.disabled = true;
      out.textContent = '测试中…';
      try {
        const r = await api.testChannel(m.id);
        out.textContent = r && r.ok
          ? `✓ ${r.model || m.id} 可用，${r.latency}ms，返回「${String(r.hint || '').trim().slice(0, 20)}」`
          : `✗ 失败：${(r && r.error) || '未知原因'}`;
      } catch (e) {
        out.textContent = '✗ 失败：' + (e && e.message ? e.message : e);
      } finally {
        btn.disabled = false;
      }
    };
  }
}
