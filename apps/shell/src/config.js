// ============================================================
// 知行 (Zhixing) — 配置模块
// 集中管理：目录路径、二进制路径、数据文件路径、默认配置、鉴权令牌
// 依赖注入：无（纯配置，被所有服务模块引用）
// ============================================================
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// 仓库根目录（nova/）：apps/shell/src → 上三级
// 数据、工作区、内核都在仓库根下统一管理，壳只是其中一层
const APP_DIR = path.join(__dirname, '..');
const ROOT_DIR = path.join(APP_DIR, '..', '..');
const DATA_DIR = process.env.NOVA_DATA_DIR || path.join(ROOT_DIR, 'data');
const WEB_DIR = path.join(APP_DIR, 'web');
const KERNEL_DIR = path.join(ROOT_DIR, 'kernel');

// 内核可执行文件：优先用仓库内 venv（Windows / POSIX 两种布局）
function resolveKernelBin(name) {
  const candidates = [
    path.join(KERNEL_DIR, '.venv', 'bin', name),
    path.join(KERNEL_DIR, '.venv', 'Scripts', name + '.exe'),
    path.join(KERNEL_DIR, '.venv', 'Scripts', name),
  ];
  return candidates.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || '';
}

// 加密安全的随机 token（hex，长度 2×n）
function cryptoRandom(n) {
  return crypto.randomBytes(n).toString('hex');
}

// 启动时把 ~/.hermes/.env 里的密钥读进环境变量（DeepSeek 等，供模型池 envKey 使用）
try {
  const envFile = path.join(process.env.HOME || os.homedir(), '.hermes', '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
} catch {}

const config = {
  appDir: APP_DIR,
  dataDir: DATA_DIR,
  webDir: WEB_DIR,

  // 服务监听
  listenPort: 53888,
  listenHost: process.env.LISTEN_HOST || '127.0.0.1',

  // 远程 agent 节点 WS 路径（节点通过该路径连回知行，复用主端口）
  nodeWsPath: '/node-ws',
  // 节点鉴权令牌：默认用主令牌；可用 ZHIXING_NODE_TOKEN 单独指定
  nodeToken: process.env.ZHIXING_NODE_TOKEN || process.env.ZHIXING_TOKEN || '',

  // 鉴权令牌：每次启动随机生成，注入前端 __ZHIXING_TOKEN__ 占位符
  authToken: process.env.ZHIXING_TOKEN || cryptoRandom(32),

  // 对外 LLM 网关令牌（octopus 式协议端点鉴权）。默认取 authToken（前端网页 token）。
  // 可用 GATEWAY_TOKEN 单独指定（对外的 agent 用这个更安全，免得把网页 token 泄露）
  gatewayToken: process.env.GATEWAY_TOKEN || process.env.ZHIXING_TOKEN || '',
  // 对外网关是否启用（默认启用；无 token 时回退 authToken）
  gatewayEnabled: true,

  // agent 二进制
  codexBin: process.env.CODEX_BIN || '/home/ubuntu/.npm-global/bin/codex',
  hermesBin: process.env.HERMES_BIN || (fs.existsSync('/home/ubuntu/hermes-agent/venv/bin/hermes')
    ? '/home/ubuntu/hermes-agent/venv/bin/hermes'
    : path.join(os.homedir(), '.local', 'bin', 'hermes')),
  dshBin: process.env.DSH_BIN || ('/home/ubuntu/.nvm/versions/node/v22.23.2/bin/node --expose-internals '
    + '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js --profile headless'),
  // devagent 执行器（仓库自带 Python 内核，ACP stdio）
  devagentBin: process.env.DEVAGENT_ACP_BIN || resolveKernelBin('devagent-acp'),

  // 工作区 / 技能目录
  defaultProject: process.env.NOVA_WORKSPACE || path.join(ROOT_DIR, 'workspace'),
  hermesSkillsDir: path.join(process.env.HOME || '/root', '.hermes', 'skills'),

  // 内核根目录（供诊断页/protocol 文档引用）
  rootDir: ROOT_DIR,
  kernelDir: KERNEL_DIR,

  // 数据文件（data 卷）
  modelsFile: path.join(APP_DIR, 'models.json'),
  skillsFile: path.join(DATA_DIR, 'skills.json'),
  approvalsFile: path.join(DATA_DIR, 'approvals.json'),

  // 默认快捷指令（通用指令，任何 agent 都能用）
  defaultSkills: [
    { id: 'blog', name: '写博客', desc: '按用户主题写一篇结构化的博客', prompt: '请根据用户提供的信息写一篇结构清晰、有深度的博客文章：' },
    { id: 'review', name: '代码审查', desc: '审查一段代码的质量与问题', prompt: '请审查以下代码，指出潜在问题、改进建议与安全性风险：' },
    { id: 'deploy', name: '部署发布', desc: '把代码部署/发布到目标环境', prompt: '请帮我把以下代码部署发布到目标环境：' },
    { id: 'explain', name: '解释代码', desc: '解释一段代码是如何工作的', prompt: '请通俗地解释以下代码的工作原理：' },
    { id: 'grill', name: 'Grill Me', desc: '苏格拉底式追问，挖掘需求', prompt: '请用苏格拉底式提问追问我的需求，帮助我理清思路：' },
  ],

  // 默认审批配置（mode: all=全部都要审批 / danger=仅危险操作 / none=默认通过）
  defaultApprovals: {
    mode: 'danger',
    enabled: false,
    requireConfirm: true,
    dangerousKeywords: ['rm -rf', 'shutdown', 'mkfs', 'dd if=', 'drop database', 'git push --force', 'sudo rm',
      'taskkill', 'taskkill /IM node', 'Stop-Process'],
  },
};

module.exports = config;