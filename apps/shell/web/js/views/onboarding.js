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
let showMore = false;  // 「其它选项」是否展开（GLM / OpenAI / 自定义）

/* 表单值必须自己存住。render() 是整块 innerHTML 重建，切到下一步时输入框被销毁，
 * 原来提交时用 val('obKey') 去读 —— 那时元素已不在 DOM，全部读成空串。
 * 后果：自填接口地址的服务商被判「缺参数」直接 400，用户点了「开始使用」毫无反应；
 * 普通服务商则会存进一个空 key，引导显示完成但第一句话就报错。 */
let form = { apiKey: '', baseUrl: '', model: '', callMe: '', itsName: 'Nova', style: '' };

const FIELD_IDS = { obKey: 'apiKey', obBase: 'baseUrl', obModel: 'model', obCall: 'callMe', obName: 'itsName', obStyle: 'style' };

/** 把当前 DOM 里还存在的输入框值收进 form（切步骤前、提交前各调一次）。
 *  加上 oninput 实时保存后这一层是兜底，防止程序化改值没触发 input 事件。 */
function collect() {
  Object.keys(FIELD_IDS).forEach((id) => {
    const e = document.getElementById(id);
    if (e) form[FIELD_IDS[id]] = e.value;
  });
}

const STEP_TITLES = [
  ['先接一个模型', '选一个服务商，填 API Key，测通了就能开始用。'],
  ['互相认识一下', '这两项会写进 USER.md 和 SOUL.md，以后随时能改。'],
  ['还能做这些', '已装的工具都在这里，跳过不影响使用。'],
];

const STEP_LABELS = ['接模型', '认识', '工具'];

/** 左侧品牌面：整页引导的另一半，纯展示，不参与交互 */
const HERO = '<div class="nx-ob-hero">'
  + '<div class="nx-ob-brand"><b>N</b><span>Nova<small>编码 agent 工作台</small></span></div>'
  + '<div class="nx-ob-hero-mid">'
  + '<p class="nx-ob-kicker">首次启动</p>'
  + '<h1>把一句话，<br><em>变成一个交付。</em></h1>'
  + '<p class="nx-ob-lead">内核跑在你自己的机器上，代码、文档、终端、浏览器一套到底。'
  + '配置只有三步，两分钟。</p>'
  + '<ul class="nx-ob-feat">'
  + '<li><i>01</i><span><b>本地内核</b><span>agent 循环在本机执行，密钥不出门</span></span></li>'
  + '<li><i>02</i><span><b>模型自由换</b><span>DeepSeek / 火山方舟 / 本地 Ollama 都能接</span></span></li>'
  + '<li><i>03</i><span><b>工具已就绪</b><span>GitHub、文件读写、联网搜索开箱可用</span></span></li>'
  + '</ul></div>'
  + '<div class="nx-ob-hero-foot"><span>v0.2.0</span><s>·</s><span>本地优先 · 数据不出机</span></div>'
  + '</div>';

function presetCard(p) {
  return '<button type="button" class="nx-ob-opt' + (p.key === picked ? ' sel' : '') + '" data-p="' + esc(p.key) + '">'
    + '<span class="nx-ob-radio"></span>'
    + '<span class="nx-ob-optx">'
    + '<span class="nx-ob-nm">' + esc(p.name) + (p.recommended ? '<em>推荐</em>' : '') + '</span>'
    + '<span class="nx-ob-ds">' + esc(p.desc) + '</span></span></button>';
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
    // 默认只露三张（DeepSeek / 火山方舟 / 本地 Ollama），其余折进「其它选项」。
    // 一上来摆六张卡片的后果是新人挑不动——这跟"选项多显得强大"是反的。
    const all = st.presets || [];
    const main = all.filter(p => (p.tier || 'main') === 'main');
    const more = all.filter(p => p.tier === 'more');
    const expanded = showMore || more.some(p => p.key === picked);
    let picker = '<div class="nx-ob-presets">'
      + main.map(presetCard).join('')
      + (expanded ? more.map(presetCard).join('') : '')
      + '</div>';
    if (more.length && !expanded) {
      picker += '<button type="button" class="nx-ob-more" id="obMore">其它选项（'
        + more.map(p => esc(p.name)).join('、') + '）</button>';
    }
    return picker
      + '<div class="nx-ob-fields">'
      + (needsKey === false ? '' : '<div class="nx-ob-fld"><label>API Key</label>'
        + '<div class="nx-ob-key"><input type="password" id="obKey" placeholder="sk-…" autocomplete="off" spellcheck="false" value="' + esc(form.apiKey) + '">'
        + '<button type="button" class="nx-ob-eye" id="obEye">显示</button></div>'
        + '<div class="nx-ob-hint">只存本机 data/ 下，不上传、不进仓库' + keyHint + '</div></div>')
      + (custom ? '<div class="nx-ob-row">'
        + '<div class="nx-ob-fld"><label>接口地址</label><input id="obBase" placeholder="https://…/v1" value="' + esc(form.baseUrl) + '"></div>'
        + '<div class="nx-ob-fld"><label>模型名</label><input id="obModel" placeholder="' + esc(cur.defaultModel || 'model-id') + '" value="' + esc(form.model) + '"></div></div>' : '')
      + '<div class="nx-ob-test"><button type="button" class="nx-ob-btn ghost" id="obTest">测试连接</button>'
      + '<span class="nx-ob-testmsg" id="obTestMsg">' + (connected ? '✓ 连接成功' : '填好后点一下，不通会告诉你原因') + '</span></div>'
      + '</div>';
  }
  if (step === 1) {
    return '<div class="nx-ob-callout">会写进 <b>USER.md</b>（怎么称呼你）和 <b>SOUL.md</b>（它叫什么、什么风格），每轮对话都带上。</div>'
      + '<div class="nx-ob-two">'
      + '<div class="nx-ob-fld"><label>你希望 Nova 怎么称呼你？</label><input id="obCall" placeholder="例：刚哥 / 老赵" value="' + esc(form.callMe) + '">'
      + '<div class="nx-ob-hint">写入 USER.md</div></div>'
      + '<div class="nx-ob-fld"><label>你想叫它什么？</label><input id="obName" value="' + esc(form.itsName || 'Nova') + '" placeholder="例：Nova / 小助">'
      + '<div class="nx-ob-hint">写入 SOUL.md</div></div></div>'
      + '<div class="nx-ob-fld" style="margin-top:8px"><label>再说一句它该怎么做（选填）</label>'
      + '<input id="obStyle" placeholder="例：说话直接，不确定就说不确定，删东西先问我" value="' + esc(form.style) + '">'
      + '<div class="nx-ob-hint">追加到 SOUL.md</div></div>';
  }
  return '<div class="nx-ob-mcp"><span class="nx-ob-mico">GH</span><span class="nx-ob-mtx">'
    + '<b>GitHub <em>已装</em></b><small>搜代码、建 Issue、提 PR、管仓库</small></span><span class="nx-ob-check">✓</span></div>'
    + '<div class="nx-ob-mcp"><span class="nx-ob-mico">FS</span><span class="nx-ob-mtx">'
    + '<b>Filesystem <em>已装</em></b><small>读写指定目录的文件</small></span><span class="nx-ob-check">✓</span></div>'
    + '<div class="nx-ob-mcp"><span class="nx-ob-mico">BS</span><span class="nx-ob-mtx">'
    + '<b>Brave Search <em class="off">需单独 Key</em></b><small>联网搜索</small></span><span class="nx-ob-check off">—</span></div>'
    + '<div class="nx-ob-hint" style="margin-top:12px">这些以后都能在「MCP」页签里开关，跳过不影响使用。</div>';
}

function render() {
  const box = document.getElementById('nxOnboard');
  if (!box || !state) return;
  const [title, sub] = STEP_TITLES[step];
  // 整页布局：左边品牌面（HERO），右边三步表单。不是浮在遮罩上的卡片——
  // 那样第一眼看像推广弹层。跳过入口留在底部一行灰字；跳过后会挂常驻提示条。
  const steps = '<ol class="nx-ob-steps">' + STEP_LABELS.map((t, i) =>
    '<li class="' + (i < step ? 'done' : (i === step ? 'on' : '')) + '">'
    + '<i>' + (i < step ? '✓' : (i + 1)) + '</i><span>' + t + '</span></li>').join('') + '</ol>';
  box.innerHTML = HERO
    + '<main class="nx-ob-main"><div class="nx-ob-form">'
    + steps
    + '<div class="nx-ob-hd"><h2>' + title + '</h2><p>' + sub + '</p></div>'
    + '<div class="nx-ob-body">' + stepHTML() + '</div>'
    // 错误提示必须落在引导页内部。之前 addErr 写进聊天消息区，而这一步全屏盖着，
    // 报错被完全遮住 —— 用户看到的就只是「点了没反应」，完全不知道败在哪。
    + '<div class="nx-ob-err" id="obErr" hidden></div>'
    + '<div class="nx-ob-foot"><span class="nx-ob-prog">'
    + (step === 0 ? '<em>必填</em>没配模型发不出消息' : '') + '</span>'
    + '<span class="nx-ob-actions">'
    + (step > 0 ? '<button type="button" class="nx-ob-btn ghost" id="obBack">上一步</button>' : '')
    + '<button type="button" class="nx-ob-btn primary" id="obNext"' + (step === 0 && !connected ? ' disabled' : '') + '>'
    + (step === 2 ? '开始使用' : '下一步') + '</button></span></div>'
    + (step === 0 ? '<div class="nx-ob-note">暂时没有 key？<a id="obSkip">先看看界面</a>（之后在设置里补，不配无法对话）</div>' : '')
    + '</div></main>';
  bind();
}

function val(id) { const e = document.getElementById(id); return e ? e.value.trim() : ''; }

/** 报错显示在引导页内部并滚动到可见处 */
function showObErr(msg) {
  const el = document.getElementById('obErr');
  if (el) {
    el.hidden = false;
    el.textContent = msg;
    try { el.scrollIntoView({ block: 'nearest' }); } catch (_) {}
  }
}

function clearObErr() {
  const el = document.getElementById('obErr');
  if (el) { el.hidden = true; el.textContent = ''; }
}

function bind() {
  const skip = document.getElementById('obSkip');
  if (skip) skip.onclick = doSkip;
  const back = document.getElementById('obBack');
  if (back) back.onclick = () => { step--; render(); };
  const next = document.getElementById('obNext');
  if (next) next.onclick = doNext;

  // 每个输入框都实时写回 form：render 会重建 DOM，不这么做切一步就丢一次。
  Object.keys(FIELD_IDS).forEach((id) => {
    const e = document.getElementById(id);
    if (!e) return;
    e.oninput = () => {
      form[FIELD_IDS[id]] = e.value;
      // 改了连接参数就作废「已连通」，逼用户重测，防止拿旧凭证直接下一步
      if (['obKey', 'obBase', 'obModel'].includes(id) && connected) {
        connected = false;
        const n = document.getElementById('obNext'); if (n) n.disabled = true;
        const m = document.getElementById('obTestMsg'); if (m) { m.className = 'nx-ob-testmsg'; m.textContent = '配置已改，请重新测试'; }
      }
    };
  });

  box_presetCards();
  if (step === 0) {
    const more = document.getElementById('obMore');
    if (more) more.onclick = () => { showMore = true; render(); };
    const test = document.getElementById('obTest');
    if (test) test.onclick = doTest;
    // 长 key 只看星号容易粘错，给一个明暗切换
    const eye = document.getElementById('obEye');
    if (eye) eye.onclick = () => {
      const k = document.getElementById('obKey');
      if (!k) return;
      const show = k.type === 'password';
      k.type = show ? 'text' : 'password';
      eye.textContent = show ? '隐藏' : '显示';
    };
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
  clearObErr();
  collect();
  const key = form.apiKey, baseUrl = form.baseUrl, model = form.model;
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
  if (step < 2) { collect(); step++; clearObErr(); render(); return; }
  // 最后一步：一次性提交。取 form 而不是去 DOM 里读 —— 第一步的输入框此刻已被销毁。
  const btn = document.getElementById('obNext');
  if (btn) { btn.disabled = true; btn.textContent = '正在保存…'; }
  clearObErr();
  try {
    const r = await api.onboardingComplete({
      model: { key: picked, apiKey: form.apiKey, baseUrl: form.baseUrl, model: form.model },
      identity: { callMe: form.callMe, itsName: form.itsName || 'Nova', style: form.style },
    });
    if (!r.ok) throw new Error(r.error || '保存失败');
    dismiss();
  } catch (e) {
    const m = '保存失败：' + ((e && e.message) || e);
    showObErr(m);
    addErr('首次配置' + m); // 留在会话里做记录（引导层关闭后才看得到）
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
  document.body.classList.remove('nx-ob-lock');
  state = null; step = 0; connected = false; showMore = false;
  form = { apiKey: '', baseUrl: '', model: '', callMe: '', itsName: 'Nova', style: '' };
}

/** 全屏铺引导。挂 body 而不是 welcome：welcome 只在空会话渲染时存在，
 *  挂在那儿会导致"进了有消息的会话就再也看不到引导"。 */
function openFull() {
  if (document.getElementById('nxOnboard')) return;
  const el = document.createElement('div');
  el.id = 'nxOnboard';
  el.className = 'nx-ob';
  document.body.appendChild(el);
  document.body.classList.add('nx-ob-lock');
  render();
}

/** 跳过/完成后仍然没有可用模型：在主界面顶部挂一条常驻提示。
 *  跳过的意义是"先看界面"，不是"假装配好了"——不提示的话，
 *  用户发的第一句话会直接报错，然后开始怀疑软件坏了。 */
function showMissingModelNote() {
  if (document.getElementById('nxMissingModel')) return;
  const host = document.getElementById('welcome') || document.body;
  const el = document.createElement('div');
  el.id = 'nxMissingModel';
  el.className = 'nx-ob-missing';
  el.innerHTML = '<b>还没有可用模型</b>现在发消息会失败。'
    + '<a id="nxMissingFix">现在配置</a>';
  host.insertBefore(el, host.firstChild);
  const fix = document.getElementById('nxMissingFix');
  if (fix) fix.onclick = () => { el.remove(); state = null; step = 0; connected = false; showMore = false; openFull(); };
}

/** 空态渲染后调用：异步查状态，未跳过且没模型才铺引导。 */
export async function maybeShowOnboarding() {
  try { state = await api.onboarding(); } catch { return; }
  if (!state) return;
  if (state.done) {
    // 走过引导（完成或跳过）但仍没有可用模型 → 提示，而不是静默
    if (!state.hasModel) showMissingModelNote();
    return;
  }
  openFull();
}
