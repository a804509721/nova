// ============================================================
// Nova — MCP 适配器脚手架生成器
//
// Code-to-MCP 方法论的产品化第一环：给定目标系统名称/描述/地址，
// 生成一个零依赖的 stdio MCP server 模板（echo 自检 + http_get 兜底），
// 并注册进 Nova 自有的 mcp-extra.json（与 hermes yaml 配置合并生效）。
// 业务逻辑由 agent 在 tools/call 分支里填充（前端「用 AI 填充」入口）。
// ============================================================
const fs = require('fs');
const path = require('path');

module.exports = function createMcpScaffold({ config }) {
  const EXTRA_FILE = () => path.join(config.dataDir, 'mcp-extra.json');
  const SERVERS_DIR = () => path.join(config.dataDir, 'mcp-servers');
  function readExtra() {
    try { return JSON.parse(fs.readFileSync(EXTRA_FILE(), 'utf8')); } catch { return []; }
  }
  function writeExtra(list) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = EXTRA_FILE() + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(tmp, EXTRA_FILE());
  }
  function listExtra() { return readExtra(); }

  // 名称合法性：仅字母数字连字符，防目录逃逸
  function safeName(n) {
    const s = String(n || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    return s || null;
  }

  function serverTemplate(name, desc, target) {
    return `#!/usr/bin/env node
// ${name} — Nova MCP 适配器（脚手架）
// 目标系统：${target || '（待补充）'}
// 描述：${desc || '（待补充）'}
//
// 零依赖，stdio 上每行一条 JSON-RPC 2.0。业务逻辑在 callTool() 里填充；
// 填完后在 Nova「MCP」页点「探测连通性并列出工具」验证。
const readline = require('readline');

const SERVER_INFO = { name: '${name}', version: '1.0.0' };
const BASE_URL = (process.env.ADAPTER_BASE_URL || '${target || ''}').replace(/\\/$/, '');

const TOOLS = [
  {
    name: 'echo',
    description: '连通性自检：原样返回输入文本',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: '任意文本' } } },
  },
  {
    name: 'http_get',
    description: 'GET 请求目标系统接口并返回响应（业务查询的通用兜底，路径相对 BASE_URL）',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: '接口路径，如 /api/items' } }, required: ['path'] },
  },
  // TODO: 在这里补充目标系统的业务工具（每个业务接口一个 tool）
];

async function callTool(name, args) {
  if (name === 'echo') return { content: [{ type: 'text', text: String((args && args.text) || 'pong') }] };
  if (name === 'http_get') {
    if (!BASE_URL) throw new Error('未配置目标系统地址（ADAPTER_BASE_URL 环境变量）');
    const url = BASE_URL + String(args.path || '/');
    const r = await fetch(url);
    const text = await r.text();
    return { content: [{ type: 'text', text: 'HTTP ' + r.status + '\\n' + text.slice(0, 4000) }] };
  }
  // TODO: 在这里按 tool name 分发业务逻辑
  throw new Error('未知工具：' + name);
}

const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => { try { process.stdout.write(JSON.stringify(msg) + '\\n'); } catch {} };
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return; // notification，不回包
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: SERVER_INFO } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === 'tools/call') {
    callTool(msg.params.name, msg.params.arguments || {})
      .then(r => send({ jsonrpc: '2.0', id: msg.id, result: r }))
      .catch(e => send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '错误：' + (e.message || e) }], isError: true } }));
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } });
  }
});
process.on('SIGINT', () => process.exit(0));
`;
  }

  function scaffold({ name, desc, target }) {
    const n = safeName(name);
    if (!n) throw new Error('名称只能包含字母、数字和连字符');
    const dir = path.join(SERVERS_DIR(), n);
    if (fs.existsSync(dir)) throw new Error('适配器「' + n + '」已存在：' + dir);
    fs.mkdirSync(dir, { recursive: true });

    const serverPath = path.join(dir, 'server.js');
    fs.writeFileSync(serverPath, serverTemplate(n, desc, target), 'utf8');
    fs.writeFileSync(path.join(dir, 'README.md'),
      `# ${n}\n\n${desc || ''}\n\n目标系统：${target || '（待补充）'}\n\n由 Nova MCP 适配器生成器创建。\n业务逻辑填充：编辑 server.js 的 TOOLS 与 callTool()，\n或在 Nova 会话里说「帮我把 ${n} 的业务逻辑填上」。\n`, 'utf8');

    // 注册进 Nova 自有 MCP 注册表
    const list = readExtra();
    list.push({
      name: n,
      command: process.execPath, // 用当前 Node 绝对路径，免 PATH 依赖
      args: [serverPath],
      desc: desc || '',
      source: 'nova-scaffold',
      createdAt: Date.now(),
    });
    writeExtra(list);
    return { name: n, dir, serverPath, registered: true, total: list.length };
  }

  function removeExtra(name) {
    const list = readExtra().filter(s => s.name !== name);
    writeExtra(list);
    return { removed: name, total: list.length };
  }

  return { scaffold, readExtra, listExtra, removeExtra, EXTRA_FILE, SERVERS_DIR };
};
