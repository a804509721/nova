// ============================================================
// Nova — 配置模块
// 集中管理：目录路径、二进制路径、数据文件路径、默认配置、鉴权令牌
// 依赖注入：无（纯配置，被所有服务模块引用）
// ============================================================
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { kernelEntry } = require('./kernel-entry');

// 仓库根目录（nova/）：apps/shell/src → 上三级
// 数据、工作区、内核都在仓库根下统一管理，壳只是其中一层
const APP_DIR = path.join(__dirname, '..');
const ROOT_DIR = path.join(APP_DIR, '..', '..');
const DATA_DIR = process.env.NOVA_DATA_DIR || path.join(ROOT_DIR, 'data');
const WEB_DIR = path.join(APP_DIR, 'web');
const KERNEL_DIR = path.join(ROOT_DIR, 'kernel');

// 加密安全的随机 token（hex，长度 2×n）
function cryptoRandom(n) {
  return crypto.randomBytes(n).toString('hex');
}

// 密钥默认只放进内存表，不注入 process.env —— 否则外壳 spawn 的内核、
// 以及内核再 spawn 的任意 shell 命令都会继承到全部模型 API key。
// 确实需要全局环境变量时显式设 NOVA_LOAD_ENV_FILE=1。
const envSecrets = {};
try {
  const envFile = path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), '.hermes', '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      const val = m[2].replace(/^['"]|['"]$/g, '');
      envSecrets[m[1]] = val;
      if (process.env.NOVA_LOAD_ENV_FILE === '1' && !process.env[m[1]]) process.env[m[1]] = val;
    }
  }
} catch {}

const config = {
  appDir: APP_DIR,
  dataDir: DATA_DIR,
  webDir: WEB_DIR,

  // 服务监听
  listenPort: Number(process.env.NOVA_PORT || process.env.PORT || 53888) || 53888,
  listenHost: process.env.LISTEN_HOST || '127.0.0.1',

  // 远程 agent 节点 WS 路径（节点通过该路径连回 Nova，复用主端口）
  nodeWsPath: '/node-ws',
  // 节点鉴权令牌：必须显式配置 NOVA_NODE_TOKEN，**不回落到主令牌**。
  // 一枚令牌同时能开网页、终端、文件、重启和节点派单，等于没有边界；
  // 未配置时节点通道整体关闭（fail-closed），而不是悄悄借主令牌。
  nodeToken: process.env.NOVA_NODE_TOKEN || '',

  // 鉴权令牌：环境变量优先，否则持久化到 data/.auth-token（见 authTokenFrom）。
  // 注入前端 __NOVA_TOKEN__ 模板标记；只在 loopback 请求时注入。
  authToken: authTokenFrom(DATA_DIR, process.env.NOVA_TOKEN),

  // 邮箱验证码登录：收件邮箱写死一个（个人用，不做用户表）。
  // 没配 NOVA_LOGIN_EMAIL 时整条登录链路关掉，登录页会提示"未启用"。
  // NOVA_MAIL_PROVIDER = smtp | console（默认 console：验证码打日志，链路可跑通）。
  // SMTP 走 envSecrets（~/.hermes/.env）或 NOVA_* 环境变量，见 email-auth.js。
  loginEmail: process.env.NOVA_LOGIN_EMAIL || '',
  mailProvider: process.env.NOVA_MAIL_PROVIDER || 'console',

  // 对外 LLM 网关：默认关闭。启用必须显式给 GATEWAY_ENABLED=1 + GATEWAY_TOKEN，
  // 且不与网页 token 共用，避免打开页面的人顺手拿到网关凭证。
  gatewayToken: process.env.GATEWAY_TOKEN || '',
  gatewayEnabled: process.env.GATEWAY_ENABLED === '1' && !!process.env.GATEWAY_TOKEN,
  // 内存密钥表（不进 process.env，见文件顶部）
  envSecrets,
  // 允许跨站调用的来源白名单；默认只允许同源
  allowedOrigins: (process.env.NOVA_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  // 审批等待上限；不再是写死的 120s 硬拒绝
  approvalTimeoutMs: Number(process.env.NOVA_APPROVAL_TIMEOUT_MS) || 10 * 60 * 1000,

  // 本机只剩两条执行路径：nova-kernel（本地内核）与 node（远程节点派单）。
  // codex / hermes / dsh 的 bin、沙箱开关与默认值已随执行器一起删除——
  // 留着这些字段只会让启动日志和可用性探测继续指向不存在的路。
  // nova-kernel 执行器（仓库自带 Python 内核，ACP stdio）。
  // 入口解析交给 kernel-entry：.venv 的 nova-acp.exe 垫片在部分环境里
  // "存在但执行被拒"，直接用会变成"装好了却一用就 WinError 5"。
  // 延迟 getter：只在真正要起内核时探测一次，不拖慢测试/纯 HTTP 启动。
  get novaKernelBin() { return kernelEntry().bin; },
  get novaAcpArgs() { return kernelEntry().args; },

  // 工作区 / 技能目录
  defaultProject: process.env.NOVA_WORKSPACE || path.join(ROOT_DIR, 'workspace'),
  hermesSkillsDir: path.join(os.homedir(), '.hermes', 'skills'),

  // 内核根目录（供诊断页/protocol 文档引用）
  rootDir: ROOT_DIR,
  kernelDir: KERNEL_DIR,

  // 数据文件（data 卷）
  // NOVA_MODELS_FILE 可覆盖：测试/多实例隔离用，默认仍是仓库内的 models.json
  modelsFile: process.env.NOVA_MODELS_FILE || path.join(APP_DIR, 'models.json'),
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
  // 默认值站在「严」的一侧：danger 模式下，命中危险规则（关键词表 + 内核分级规则）
  // 或工具声明 approval_level=always 时才弹窗，普通命令不打断工作流。
  // 此前默认 enabled:false → mode 'none' → autoApprove=true → 一次都不问，
  // 等于把「模型会不会执行破坏性命令」完全交给运气。
  defaultApprovals: {
    mode: 'danger',
    enabled: true,
    requireConfirm: true,
    dangerousKeywords: ['rm -rf', 'shutdown', 'mkfs', 'dd if=', 'drop database', 'git push --force', 'sudo rm',
      'taskkill', 'taskkill /IM node', 'Stop-Process',
      'Remove-Item -Recurse', 'rd /s', 'del /s', 'format ', 'diskpart', 'Stop-Computer',
      'Set-ExecutionPolicy', 'reg delete'],
  },
};

// 节点令牌 fail-closed：此前未配置时会回落到主令牌，等于把"能开所有门的主钥匙"
// 复制一把给远程节点。现在不允许回落——未配置就整体关闭节点通道。
if (!config.nodeToken) {
  console.warn('[config] 未配置 NOVA_NODE_TOKEN：远程节点通道已关闭（不再借用主令牌）');
}

// 网页端鉴权令牌：环境变量优先，否则**持久化**到 data/.auth-token。
//
// 为什么不再每次启动随机：令牌随页面注入（index.html 的 __NOVA_TOKEN__），
// 而页面可能已经开了很久。工作台一重启令牌就换，旧页面还拿着旧令牌去连 WS，
// 服务端一律拒绝——表现是「回复不实时出消息，要刷新页面才能看到」，控制台里
// 只有一串 401，界面上什么都不说。自动重启 / 崩溃自愈每次都会踩到。
// 持久化之后：重启后旧页面用同一个令牌重连成功，ws-replay 再把断线期间的
// 增量补上，用户连"刷新"都不用按。
// 仍然是本机私有的东西：文件权限 0600，且只在 loopback 请求时注入页面。
// （本函数在 module.exports 之前调用，见 authToken 字段。）
function authTokenFrom(dataDir, explicit) {
  if (explicit) return explicit;
  const file = path.join(dataDir, '.auth-token');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved.length >= 32) return saved;
  } catch { /* 没有就生成 */ }
  const token = cryptoRandom(32);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, token + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch { /* 落不了盘就退化成本次启动有效，不影响可用性 */ }
  return token;
}

// 内核专用钥匙：只能签发产物预览链接（/api/files/link），拿不到任何数据接口。
// 由主令牌派生 —— 主令牌一换它自动失效，不用两处同步；也不把主令牌交给内核。
config.agentKey = require('crypto').createHash('sha256')
  .update('nova-agent-link:' + config.authToken).digest('hex').slice(0, 32);

// 对外访问地址（https://nova.corepu.com 这种）。签发预览链接时优先用它：
// 内核是从本机 127.0.0.1 调的接口，按请求 Host 推出来的地址用户根本打不开。
config.publicUrl = (process.env.NOVA_PUBLIC_URL || '').replace(/\/+$/, '');

module.exports = config;
