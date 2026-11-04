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
