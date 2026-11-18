/* ===== 配对手机 =====
 * 桌面点「配对手机」→ 生成 6 位一次性码（5 分钟有效）→ 手机打开 /m.html 输码
 * → 换一个独立设备令牌（可单独吊销），写进手机 localStorage。
 */
import { openModal, closeModal } from '../modal.js';
import { api } from '../api.js';
import { esc } from '../utils.js';

function renderDevices(list) {
  const active = (list || []).filter(d => !d.revoked);
  if (!active.length) return '<div class="setnote">还没有配对过设备。</div>';
  const rows = active.map(d =>
    '<div style="display:flex;align-items:center;gap:8px;padding:5px 0;border-top:1px solid var(--line,#262b36)">' +
      '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
        esc(d.name || d.id) + (d.ip ? '（' + esc(d.ip) + '）' : '') +
      '</span>' +
      '<button class="btn" type="button" data-revoke="' + esc(d.id) + '" style="padding:3px 9px;font-size:12px">吊销</button>' +
    '</div>').join('');
  return '<div class="setnote" style="margin-bottom:4px">已配对 ' + active.length + ' 台（上限 20）：</div>' + rows;
}

function show(data) {
  const body =
    '<p class="setnote" style="margin-top:0">手机浏览器打开下面的地址，输入这 6 位码。码 5 分钟内有效，只能用一次。</p>' +
    '<div style="font:700 32px/1.25 ui-monospace,Menlo,monospace;letter-spacing:.26em;text-align:center;padding:12px 0">' + esc(data.code) + '</div>' +
    '<div style="font:12.5px/1.5 ui-monospace,monospace;color:var(--muted2);word-break:break-all;text-align:center">' + esc(data.url) + '</div>' +
    '<div id="pairDev" style="margin-top:12px">' + renderDevices(data.devices) + '</div>';
  const foot = '<button class="btn" id="pairAgain" type="button">重新生成</button>' +
               '<button class="btn" id="pairCopy" type="button">复制地址</button>' +
               '<button class="btn-primary" id="pairClose" type="button">关闭</button>';
  openModal('配对手机', body, foot);
  document.getElementById('pairClose').onclick = closeModal;
  document.getElementById('pairCopy').onclick = () => {
    const btn = document.getElementById('pairCopy');
    navigator.clipboard.writeText(data.url).then(() => { btn.textContent = '已复制'; setTimeout(() => btn.textContent = '复制地址', 1500); })
      .catch(() => { btn.textContent = '复制失败'; });
  };
  document.getElementById('pairAgain').onclick = async () => {
    try { show(await api.pairNew()); }
    catch (e) { alert('生成失败：' + (e.message || e)); }
  };
  // 吊销：设备令牌等同主令牌权限，必须能一键踢掉
  const devBox = document.getElementById('pairDev');
  if (devBox) devBox.onclick = async (e) => {
    const btn = e.target.closest('[data-revoke]');
    if (!btn || btn.disabled) return;
    if (!confirm('吊销后这台设备立即掉线，需要重新配对。确定？')) return;
    btn.disabled = true;
    try { await api.pairRevoke(btn.dataset.revoke); show(await api.pairNew()); }
    catch (err) { btn.disabled = false; alert('吊销失败：' + (err.message || err)); }
  };
}

export async function openPairing() {
  try {
    show(await api.pairNew());
  } catch (e) {
    openModal('配对手机', '<p class="setnote">生成配对码失败：' + esc(e.message || String(e)) + '</p>',
      '<button class="btn-primary" id="pairClose" type="button">关闭</button>');
    document.getElementById('pairClose').onclick = closeModal;
  }
}
