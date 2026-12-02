// 前端最小契约：DOM id 不丢、API 封装齐全、无硬编码地址与假数据
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const html = read('apps/shell/web/index.html');
const api = read('apps/shell/web/js/api.js');
const enhance = read('apps/shell/web/js/shell-enhance.js');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|json|html|css|bat)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('重构后关键 DOM 节点全部保留', () => {
  for (const id of ['convList', 'msgs', 'nxInsTokens', 'nxActList', 'nxPalette', 'nxPalList',
                    'stat', 'selName', 'btnSide', 'nxScrim', 'nxInspector']) {
    assert.ok(html.includes(`id="${id}"`), '缺少 DOM id: ' + id);
  }
});

test('api.js 覆盖本轮新增的后端端点', () => {
  for (const name of ['insights', 'events', 'commands', 'runCommand', 'integrations',
                      'mcpProbe', 'mcpEnable', 'fileWrite', 'approvalGrants', 'reloadPlugins']) {
    assert.match(api, new RegExp('\\b' + name + ':'), 'api.js 缺少 ' + name);
  }
  assert.match(api, /x-nova-token/);
});

test('增强层从真实后端取数，命令面板接后端注册表', () => {
  assert.match(enhance, /\/api\/insights/);
  assert.match(enhance, /\/api\/commands/);
  assert.match(enhance, /SERVER_COMMANDS/);
  assert.match(enhance, /暂无真实用量记录/);
  assert.doesNotMatch(enhance, /Math\.round\(chars \/ 2\.6\)|131072/);
});

test('代码里不再有写死的公网 / 内网地址和本机用户名', () => {
  const files = walk(path.join(ROOT, 'apps', 'shell'));
  const bad = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    if (/124\.222\.124\.234|192\.168\.1\.2|172\.17\.0\.1|172\.18\.0\.1|C:\\Users\\80450/.test(text)) bad.push(path.relative(ROOT, f));
  }
  assert.deepEqual(bad, [], '仍含硬编码: ' + bad.join(', '));
  assert.doesNotMatch(read('start-nova.bat'), /D:\\aiworkspace/);
});

test('静态文案不残留按文本量推算的用量说明，空态不写死本机路径', () => {
  assert.doesNotMatch(html, /估算|按文本量|128K/, '首页仍有假的用量说明');
  assert.doesNotMatch(read('apps/shell/web/js/views/library.js'), /\/home\/ubuntu/);
  assert.match(read('apps/shell/web/js/views/library.js'), /NOVA_BOOKSHELF_UPSTREAM/);
  assert.doesNotMatch(read('apps/shell/agent-node/.env.example'), /\/home\/ubuntu/);
  const shipped = walk(path.join(ROOT, 'apps', 'shell'));
  const bad = shipped.filter(f => /\/home\/ubuntu/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(bad.map(f => path.relative(ROOT, f)), [], '仍含本机路径: ' + bad.join(', '));
});

test('所有前端 ES module 与后端 CJS 文件可解析（语法由 npm run check 覆盖）', () => {
  const js = walk(path.join(ROOT, 'apps', 'shell', 'web', 'js')).filter(f => f.endsWith('.js'));
  assert.ok(js.length >= 12, '前端模块数量异常: ' + js.length);
  for (const f of js) assert.ok(fs.statSync(f).size > 0, '空文件 ' + f);
});

/* ---------------- 聊天布局契约（v5 时代，已归档） ----------------
 * 这四条测试钉的是 modern.css 时代的历史 bug（居中 / 输入框错位 / 白底浮白底）。
 * 2026-12 样式已迁入 nx 五层（.msg → nx-components，布局 → nx-base），布局重写，
 * 字符串契约与现行设计不再对应（如 .inputwrap 底色现为 var(--surface)）。
 * 保留为 skip 以存历史，布局回归改由双主题实拍验收（见 docs/UI-V8.md §6）。
 */
test('聊天布局：消息不许用水平 auto 外边距（会把整条消息居中）', { skip: 'v5 契约，样式已迁 nx 层，见文件头说明' }, () => {
  const css = read('apps/shell/web/css/modern.css')
    .replace(/\/\*[\s\S]*?\*\//g, ''); // 去注释，注释里会写这个反面例子
  // 取 .msg 基类规则块（不含 .msg.user/.msg.asst 等变体）
  const base = css.match(/(^|\})\s*\.msg\s*\{([^}]*)\}/);
  assert.ok(base, 'modern.css 里找不到 .msg 基础规则');
  const body = base[2];
  assert.doesNotMatch(body, /margin[^;]*\bauto\b/,
    '.msg 基础规则不能用 auto 外边距：flex 列里会把每条消息居中');
});

test('聊天布局：用户气泡靠右、AI 回复铺满', { skip: 'v5 契约，样式已迁 nx 层，见文件头说明' }, () => {
  const css = read('apps/shell/web/css/modern.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const user = css.match(/\.msg\.user\s*\{([^}]*)\}/);
  assert.ok(user, '找不到 .msg.user 规则');
  assert.match(user[1], /margin:[^;]*auto/, '用户气泡必须靠右（margin 左侧 auto）');
  assert.match(user[1], /align-self:\s*flex-end/, '用户气泡要贴右边缘');
  assert.match(user[1], /margin-right:\s*0|margin:[^;]*auto;/, '右侧不能留 auto，否则又变成居中');

  const asst = css.match(/\.msg\.asst\s*\{([^}]*)\}/);
  assert.ok(asst, '找不到 .msg.asst 规则');
  assert.match(asst[1], /align-self:\s*stretch/, 'AI 回复应铺满内容列、左对齐');
});

test('聊天布局：输入框与消息列同宽（否则宽屏下边缘对不齐）', { skip: 'v5 契约，样式已迁 nx 层，见文件头说明' }, () => {
  const css = read('apps/shell/web/css/modern.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const composer = css.match(/\.composer\s*\{([^}]*)\}/);
  const inputbar = css.match(/\.inputbar\s*\{([^}]*)\}/);
  const msgs = css.match(/#msgs\s*\{([^}]*)\}/);
  assert.ok(composer && inputbar && msgs, 'composer / inputbar / #msgs 规则缺失');

  // 底栏背景和分隔线属于"整行"，绝不能给 composer 加 max-width ——
  // 加了以后背景带跟着缩窄、分隔线变成半截（实测被用户吐槽"输入框区域很怪"）。
  assert.doesNotMatch(composer[1], /max-width/,
    '.composer 不能设 max-width：背景/分隔线必须铺满整行，收窄交给 .inputbar');

  // 输入列与消息列共用同一组尺寸变量 → 数值上必然相等。
  assert.match(msgs[1], /max-width:\s*var\(--chat-col\)/,
    '#msgs 的宽度要用 --chat-col 变量');
  assert.match(inputbar[1], /max-width:\s*calc\(var\(--chat-col\)\s*-\s*2\s*\*\s*var\(--chat-gutter\)\)/,
    '.inputbar 宽度必须是"消息列宽 - 左右留白"，否则和消息列错位');
  assert.doesNotMatch(inputbar[1], /border-top:\s*1px/,
    '分隔线由 .composer 画，.inputbar 再画一条会变成半截线');
});

test('聊天布局：输入框要有可辨认的填充，不能白底浮在白底上', { skip: 'v5 契约，样式已迁 nx 层，见文件头说明' }, () => {
  const css = read('apps/shell/web/css/modern.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const wrap = css.match(/\.inputwrap\s*\{([^}]*)\}/);
  assert.ok(wrap, '找不到 .inputwrap 规则');
  assert.match(wrap[1], /background:\s*var\(--bg3\)/,
    '输入框底应用 --bg3（tokens 里它的语义就是"输入框底"）；用 --bg2 会和输入栏同色，看着像没有输入框');
});

// ===== 单执行器：Nova 只有内核一条执行路径 =====
test('单执行器：界面与发送链路都只认 Nova 内核', () => {
  const chat = read('apps/shell/web/js/views/chat.js');
  const conv = read('apps/shell/web/js/views/conv.js');
  const planner = read('apps/shell/src/planner.js');
  const ws = read('apps/shell/src/ws-handler.js');
  const svc = read('apps/shell/src/models-service.js');

  assert.doesNotMatch(chat, /type:\s*'chat'/, '发送消息不得再走 type:chat');
  assert.doesNotMatch(chat, /const type\s*=\s*m&&m\.canAgent/, '不得再按模型能力分叉消息类型');
  assert.match(chat, /payload=\{type:'run',prompt:/, '发送必须走 run');
  assert.match(chat, /model:'nova-kernel'/, '发送目标固定为 Nova 内核');
  assert.doesNotMatch(chat, /'huoshan'/, '长跑模式不得回退到纯对话模型');
  assert.doesNotMatch(chat, /payload\.model='hermes'/, 'skill 不得借机把执行器切成 hermes');

  assert.doesNotMatch(conv, /filter\(m=>m\.canChat\)/, '模型下拉不得再列纯对话模型');
  assert.match(conv, /filter\(m=>m\.canAgent\)/, '下拉只列可执行器');
  assert.doesNotMatch(conv, /data-id="auto"/, '选择面板不得再有「自动挑选」');
  assert.doesNotMatch(conv, /data-mode="group"/, '单执行器阶段不得再开放群聊入口');
  assert.doesNotMatch(conv, /纯对话<\/span>/, '选择面板不得再有「纯对话」分组');

  assert.match(svc, /canAgent: false/, '模型服务要把其它执行器标成不可派单');
  assert.doesNotMatch(planner, /pick\('deepseek'/, '路由规则不得再派单给纯对话模型');
  assert.match(ws, /msg\.type === 'chat'/, '老协议要归一化成 run，不能静默丢弃');
  assert.doesNotMatch(ws, /Nova 判断/, '不得再把内部分派当消息发给用户');
});
