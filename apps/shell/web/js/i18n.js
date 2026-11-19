/* ===== i18n：zh-CN / en-US =====
 *
 * 做法：字典以「中文原文」为键（不用给每个元素起 key，也不用改 4000 行 HTML）。
 * applyI18n() 遍历文本节点与 title/placeholder/aria-label，
 * 命中字典就替换，并把原文记进 WeakMap；切回中文时原样还原。
 *
 * 动态渲染的视图（任务、记忆、事件…）靠 MutationObserver 自动补翻，
 * 所以不需要在每个 render 函数里手动调。
 *
 * 不翻译的东西：会话内容（用户数据）、后端返回的错误文案。
 */

export const LANGS = ['zh-CN', 'en-US'];
const KEY = 'nova.lang';

export const DICT = {
  // ---- 侧栏导航 ----
  '对话': 'Chat',
  '内容': 'Content',
  '扩展': 'Extensions',
  '运行': 'Runtime',
  '系统': 'System',
  '会话': 'Chats',
  '任务': 'Tasks',
  '文件': 'Files',
  '资料库': 'Library',
  '记忆': 'Memory',
  '技能': 'Skills',
  '应用': 'Apps',
  '执行器': 'Runtimes',
  '事件': 'Events',
  '用量': 'Usage',
  '渠道': 'Channels',
  '设置': 'Settings',
  '主题': 'Theme',
  '主导航': 'Main navigation',
  '任务中心': 'Task center',
  '资料库：章节/长文档': 'Library: chapters & long docs',
  '记忆库 + 全局检索': 'Memory + global search',
  '执行器 / 节点': 'Runtimes / nodes',
  '事件 / 审计': 'Events / audit',
  '用量 / 成本': 'Usage / cost',
  '渠道 / 集成': 'Channels / integrations',
  '切换明暗主题': 'Toggle theme',
  '切换语言（中文 / English）': 'Switch language (中文 / English)',
  '语言': 'Language',

  // ---- 会话视图骨架 ----
  '未命名会话': 'Untitled chat',
  '连接中': 'Connecting',
  '已断开，重连中…': 'Disconnected, reconnecting…',
  '消息全员可见·各自接话': 'All messages visible · each replies',
  '讨论轮数': 'Rounds',
  '打开侧栏': 'Open sidebar',
  '终端（显示/隐藏）': 'Terminal (show/hide)',
  '运行面板（计划 / 命令）': 'Run panel (plan / commands)',
  '当前会话的执行器': 'Runtime for this chat',
  '添加图片或视频': 'Add image or video',
  '编排模式：把大目标交给 Nova 拆解成分步任务，由内核依次执行并汇总': 'Orchestrate: hand a big goal to Nova, it splits into steps and the kernel runs them in order',
  '长跑模式：给一个目标，agent 多轮自主推进，每轮自动 commit 并在此报备': 'Long run: give one goal, the agent keeps pushing round by round, commits each round and reports here',
  '连接状态': 'Connection status',
  '输入任务，/ 选技能或指令，回车发送…': 'Type a task, / for skills, Enter to send…',
  '放大输入框': 'Expand input',
  '发送': 'Send',
  '停止': 'Stop',

  // ---- 常见按钮/标签（动态视图里也会命中）----
  '新建': 'New',
  '＋ 新建': '＋ New',
  '＋ 新建项目': '＋ New project',
  '＋ 添加': '＋ Add',
  '搜索': 'Search',
  '刷新': 'Refresh',
  '保存': 'Save',
  '取消': 'Cancel',
  '删除': 'Delete',
  '关闭': 'Close',
  '复制': 'Copy',
  '重试': 'Retry',
  '重命名': 'Rename',
  '加载中…': 'Loading…',
  '暂无会话': 'No chats yet',
  '暂无数据': 'No data',
};

// 带变量的动态文案：整句对不上字典，就按前缀/后缀规则翻，变量部分原样保留
const RULES = [
  [/^已连接/, () => 'Connected'],
  [/^未连接/, () => 'Disconnected'],
  [/^连接中$/, () => 'Connecting'],
  [/^远程节点离线/, () => 'Remote node offline'],
  [/（未安装）$/, (s) => s.replace('（未安装）', ' (not installed)')],
  [/^分支：/, (s) => s.replace(/^分支：/, 'Fork: ')],
  [/^停止中/, () => 'Stopping'],
  [/^思考中/, () => 'Thinking'],
];

// 长句里夹着的常见词：整句对不上字典时按词表替换（只对 UI 骨架生效，
// 会话列表/模型名等数据区已标 data-i18n-skip，不会被误翻）
const GLOSSARY = [
  [/微信/g, 'WeChat'],
  [/节点/g, 'node'],
  [/内核/g, 'kernel'],
  [/分支/g, 'fork'],
  [/未安装/g, 'not installed'],
  [/已连接/g, 'Connected'],
  [/已停止/g, 'stopped'],
];

let lang = 'zh-CN';
const origText = new WeakMap();     // TextNode -> 原文
const origAttr = new WeakMap();     // Element -> { attr: 原文 }
let applying = false;
let observer = null;

export function getLang() { return lang; }

export function setLang(next) {
  lang = LANGS.includes(next) ? next : 'zh-CN';
  try { localStorage.setItem(KEY, lang); } catch {}
  document.documentElement.setAttribute('lang', lang);
  applyI18n(document.body);
  window.dispatchEvent(new CustomEvent('nova:lang', { detail: { lang } }));
  return lang;
}

export function initLang() {
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch {}
  lang = LANGS.includes(saved) ? saved : 'zh-CN';
  document.documentElement.setAttribute('lang', lang);
  if (lang !== 'zh-CN') applyI18n(document.body);
  if (!observer && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver((records) => {
      if (applying || lang === 'zh-CN') return;
      for (const r of records) {
        if (r.type === 'attributes') { applyI18n(r.target); continue; }
        if (r.type === 'characterData') applyI18n(r.target.parentNode || document.body);
        else r.addedNodes.forEach(n => {
          if (n.nodeType === 1) applyI18n(n);
          else if (n.nodeType === 3) applyI18n(n.parentNode || document.body);
        });
      }
    });
    observer.observe(document.body, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ATTRS,   // JS 会重设 title，不盯属性就漏翻
    });
  }
  return lang;
}

const ATTRS = ['title', 'placeholder', 'aria-label'];

function translate(text) {
  const t = text.trim();
  if (!t) return null;
  if (lang === 'zh-CN') return null;
  if (DICT[t] != null) return DICT[t];
  for (const [re, fn] of RULES) if (re.test(t)) return fn(t);
  if (!/[\u4e00-\u9fff]/.test(t)) return null;
  let out = t;
  for (const [re, rep] of GLOSSARY) out = out.replace(re, rep);
  return out === t ? null : out;
}

// 还原：把之前被换掉的节点改回中文
function restore(node) {
  const prev = origText.get(node);
  if (prev != null) { node.nodeValue = prev; origText.delete(node); }
}

export function applyI18n(root) {
  if (!root) return;
  applying = true;
  try {
    if (lang === 'zh-CN') {
      // 切回中文：只还原我们改过的
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const nodes = [];
      let n;
      while ((n = walker.nextNode())) if (origText.has(n)) nodes.push(n);
      nodes.forEach(restore);
      root.querySelectorAll && root.querySelectorAll('[title],[placeholder],[aria-label]').forEach(el => {
        const saved = origAttr.get(el);
        if (!saved) return;
        for (const [attr, val] of Object.entries(saved)) { el.setAttribute(attr, val); }
        origAttr.delete(el);
      });
      return;
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentNode;
      if (!parent || /^(SCRIPT|STYLE|CODE|PRE|TEXTAREA)$/.test(parent.nodeName)) continue;
      if (parent.closest && parent.closest('[data-i18n-skip],.nx-ch-title')) continue;   // 模型名/渠道号/会话标题不翻
      const raw = node.nodeValue;
      const en = translate(raw);
      if (en == null) continue;
      if (!origText.has(node)) origText.set(node, raw);
      const lead = raw.match(/^\s*/)[0];
      const tail = raw.match(/\s*$/)[0];
      node.nodeValue = lead + en + tail;
    }

    if (root.querySelectorAll) {
      // root 自己也可能带属性（MutationObserver 属性变更时就是这种情况），要先算它
      const attrTargets = [];
      if (root.nodeType === 1 && root.matches('[title],[placeholder],[aria-label]')) attrTargets.push(root);
      root.querySelectorAll('[title],[placeholder],[aria-label]').forEach(el => attrTargets.push(el));
      attrTargets.forEach(el => {
        const saved = origAttr.get(el) || {};
        let touched = false;
        for (const attr of ATTRS) {
          const cur = el.getAttribute(attr);
          if (!cur) continue;
          if (el.closest('[data-i18n-skip]')) continue;
          // JS 会把 title 重新写回中文（chat.js:868 这类），所以每次都重译；
          // 原文只在第一次记，避免"英文当原文"来回抖。
          const en = translate(cur);
          if (en == null) continue;
          if (saved[attr] == null) saved[attr] = cur;
          touched = true;
          el.setAttribute(attr, en);
        }
        if (touched) origAttr.set(el, saved);
      });
    }
  } finally {
    applying = false;
  }
}

// JS 里需要拼文案时用它：t('发送') → 'Send'
export function t(zh) {
  if (lang === 'zh-CN') return zh;
  return DICT[zh] == null ? zh : DICT[zh];
}