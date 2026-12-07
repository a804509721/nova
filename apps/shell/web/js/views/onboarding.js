/* ===== 首次启动引导卡片 =====
 * 塞在聊天空态里，不弹窗、不拦路：用户想直接聊就直接聊，想配就三步配好。
 * 三步：①模型（必填：测通才能下一步）②称呼（选填）③MCP 展示（选填）
 * 完成后 / 跳过后由后端写 data/first-run-done.json，以后不再出现。
 */
import { api } from '../api.js';
import { esc } from '../utils.js';
import { addErr } from './chat.js';

let state = null;      // GET /api/onboarding 的结果
let step = 0;
let connected = false;
let picked = 'deepseek';
let busy = false;

const STEP_TITLES = [
  ['先接一个模型', '选一个服务商，填 API Key，测通了就能开始用。'],
  ['互相认识一下', '这两项会写进 USER.md 和 SOUL.md，以后随时能改。'],
  ['还能做这些', '已装的工具都在这里，跳过不影响使用。'],
];

function presetCard(p) {
  return '<button type="button" class="nx-ob-opt' + (p.key === picked ? ' sel' : '') + '" data-p="' + esc(p.key) + '">'
    + '<span class="nx-ob-nm"><i></i>' + esc(p.name) + (p.recommended ? '<em>推荐</em>' : '') + '</span>'
    + '<span class="nx-ob-ds">' + esc(p.desc) + '</span></button>';
}

function stepHTML() {
  const st = state || { presets: [] };
  if (step === 0) {
    const cur = st.presets.find(p => p.key === picked) || {};
    const custom = cur.custom;
    const needsKey = cur.needsKey;
    // 「去哪拿 key」必须给入口：新人卡在这一步的概率比卡在地址/模型名高得多
    const keyHint = cur.keyUrl
      ? ' · <a href="' + esc(cur.keyUrl) + '" target="_blank" rel="noopener">还没 key？去申请</a>'
      : '';
    return '<div class="nx-ob-presets">' + st.presets.map(presetCard).join('') + '</div>'
      + '<div class="nx-ob-fields">'
      + (needsKey === false ? '' : '<div class="nx-ob-fld"><label>API Key</label>'
        + '<input type="password" id="obKey" placeholder="sk-…" autocomplete="off">'
        + '<div class="nx-ob-hint">只存本机 data/ 下，不上传、不进仓库' + keyHint + '</div></div>')
      + (custom ? '<div class="nx-ob-row">'
        + '<div class="nx-ob-fld"><label>接口地址</label><input id="obBase" placeholder="https://…/v1"></div>'
        + '<div class="nx-ob-fld"><label>模型名</label><input id="obModel" placeholder="' + esc(cur.defaultModel || 'model-id') + '"></div></div>' : '')
      + '<div class="nx-ob-test"><button type="button" class="nx-ob-btn ghost" id="obTest">测试连接</button>'
      + '<span class="nx-ob-testmsg" id="obTestMsg">' + (connected ? '✓ 连接成功' : '填好后点一下，不通会告诉你原因') + '</span></div>'
      + '</div>';
  }
  if (step === 1) {
    return '<div class="nx-ob-callout">会写进 <b>USER.md</b>（怎么称呼你）和 <b>SOUL.md</b>（它叫什么、什么风格），每轮对话都带上。</div>'
      + '<div class="nx-ob-two">'
      + '<div class="nx-ob-fld"><label>你希望 Nova 怎么称呼你？</label><input id="obCall" placeholder="例：刚哥 / 老赵">'
      + '<div class="nx-ob-hint">写入 USER.md</div></div>'
      + '<div class="nx-ob-fld"><label>你想叫它什么？</label><input id="obName" value="Nova" placeholder="例：Nova / 小助">'
      + '<div class="nx-ob-hint">写入 SOUL.md</div></div></div>'
      + '<div class="nx-ob-fld" style="margin-top:8px"><label>再说一句它该怎么做（选填）</label>'
      + '<input id="obStyle" placeholder="例：说话直接，不确定就说不确定，删东西先问我">'
      + '<div class="nx-ob-hint">追加到 SOUL.md</div></div>';
  }
  return '<div class="nx-ob-mcp"><span class="nx-ob-mico">🐙</span><span class="nx-ob-mtx">'
    + '<b>GitHub <em>已装</em></b><small>搜代码、建 Issue、提 PR、管仓库</small></span><span class="nx-ob-check">✓</span></div>'
    + '<div class="nx-ob-mcp"><span class="nx-ob-mico">📁</span><span class="nx-ob-mtx">'
    + '<b>Filesystem <em>已装</em></b><small>读写指定目录的文件</small></span><span class="nx-ob-check">✓</span></div>'
    + '<div class="nx-ob-mcp"><span class="nx-ob-mico">🔍</span><span class="nx-ob-mtx">'
    + '<b>Brave Search <em class="off">需单独 Key</em></b><small>联网搜索</small></span><span class="nx-ob-check off">—</span></div>'
    + '<div class="nx-ob-hint" style="margin-top:12px">这些以后都能在「MCP」页签里开关，跳过不影响使用。</div>';
}

function render() {
  const box = document.getElementById('nxOnboard');
  if (!box || !state) return;
  const [title, sub] = STEP_TITLES[step];
  box.innerHTML = '<div class="nx-ob-top">'
    + '<span class="nx-ob-brand"><b>N</b> Nova <i>· 首次启动</i></span>'
    + '<button type="button" class="nx-ob-skip" id="obSkip">暂时跳过</button>'
    + '<div class="nx-ob-steps">' + [0, 1, 2].map(i => '<span class="' + (i < step ? 'done' : (i === step ? 'on' : '')) + '"></span>').join('') + '</div></div>'
    + '<div class="nx-ob-hd"><h2>' + title + '</h2><p>' + sub + '</p></div>'
    + '<div class="nx-ob-body">' + stepHTML() + '</div>'
    + '<div class="nx-ob-foot"><span class="nx-ob-prog">第 ' + (step + 1) + ' / 3 步' + (step === 0 ? ' <em>必填</em>' : '') + '</span>'
    + '<span class="nx-ob-actions">'
    + (step > 0 ? '<button type="button" class="nx-ob-btn ghost" id="obBack">上一步</button>' : '')
    + '<button type="button" class="nx-ob-btn primary" id="obNext"' + (step === 0 && !connected ? ' disabled' : '') + '>'
    + (step === 2 ? '开始使用' : '下一步') + '</button></span></div>';
  bind();
}

function val(id) { const e = document.getElementById(id); return e ? e.value.trim() : ''; }

function bind() {
  const skip = document.getElementById('obSkip');
  if (skip) skip.onclick = doSkip;
  const back = document.getElementById('obBack');
  if (back) back.onclick = () => { step--; render(); };
  const next = document.getElementById('obNext');
  if (next) next.onclick = doNext;

  box_presetCards();
  if (step === 0) {
    const test = document.getElementById('obTest');
    if (test) test.onclick = doTest;
    // 改了 key / 地址就撤销"已连通"状态，逼用户重新测——防止拿旧凭证直接下一步
    ['obKey', 'obBase', 'obModel'].forEach(id => {
      const e = document.getElementById(id);
      if (e) e.oninput = () => {
        if (connected) {
          connected = false;
          const n = document.getElementById('obNext'); if (n) n.disabled = true;
          const m = document.getElementById('obTestMsg'); if (m) m.textContent = '配置已改，请重新测试';
        }
      };
    });
  }
}

function box_presetCards() {
  const box = document.getElementById('nxOnboard');
  if (!box) return;
  box.querySelectorAll('.nx-ob-opt').forEach(b => {
    b.onclick = () => { picked = b.dataset.p; connected = false; render(); };
  });
}

async function doTest() {
  if (busy) return;
  const msg = document.getElementById('obTestMsg');
  const btn = document.getElementById('obTest');
  const key = val('obKey'), baseUrl = val('obBase'), model = val('obModel');
  busy = true;
  if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
  if (msg) { msg.className = 'nx-ob-testmsg wait'; msg.textContent = '正在连接…'; }
  try {
    const r = await api.onboardingTest({ preset: picked, apiKey: key, baseUrl, model });
    if (r.ok) {
      connected = true;
      if (msg) { msg.className = 'nx-ob-testmsg ok'; msg.textContent = '✓ 连接成功 · ' + (r.model || '') + ' · ' + (r.latency || 0) + 'ms'; }
      const n = document.getElementById('obNext'); if (n) n.disabled = false;
    } else {
      connected = false;
      if (msg) { msg.className = 'nx-ob-testmsg err'; msg.textContent = '✗ ' + (r.error || '连接失败'); }
    }
  } catch (e) {
    connected = false;
    if (msg) { msg.className = 'nx-ob-testmsg err'; msg.textContent = '✗ ' + ((e && e.message) || e); }
  } finally {
    busy = false;
    if (btn) { btn.disabled = false; btn.textContent = '测试连接'; }
  }
}

async function doNext() {
  if (step < 2) { step++; render(); return; }
  // 最后一步：一次性提交
  const btn = document.getElementById('obNext');
  if (btn) { btn.disabled = true; btn.textContent = '正在保存…'; }
  try {
    const r = await api.onboardingComplete({
      model: { key: picked, apiKey: val('obKey'), baseUrl: val('obBase'), model: val('obModel') },
      identity: { callMe: val('obCall'), itsName: val('obName') || 'Nova', style: val('obStyle') },
    });
    if (!r.ok) throw new Error(r.error || '保存失败');
    dismiss();
  } catch (e) {
    addErr('首次配置保存失败：' + ((e && e.message) || e));
    if (btn) { btn.disabled = false; btn.textContent = '开始使用'; }
  }
}

async function doSkip() {
  try { await api.onboardingSkip(); } catch (_) {}
  dismiss();
}

function dismiss() {
  const box = document.getElementById('nxOnboard');
  if (box) box.remove();
  state = null; step = 0; connected = false;
}

/** 空态渲染后调用：异步查状态，未跳过且没模型才插入卡片。 */
export async function maybeShowOnboarding() {
  try { state = await api.onboarding(); } catch { return; }
  if (!state || state.done) return;
  const host = document.getElementById('welcome');
  if (!host || document.getElementById('nxOnboard')) return;
  const el = document.createElement('div');
  el.id = 'nxOnboard';
  el.className = 'nx-ob';
  host.insertBefore(el, host.firstChild);
  render();
}
