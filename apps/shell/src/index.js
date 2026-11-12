// ============================================================
// Nova — 应用入口
//
// 核心壳只装配骨架：HTTP/WS、store、模型池、agent 调度。
// 其余功能（长跑/后台任务/定时任务/终端/TTS/网关…）全部是插件，
// 放在 apps/shell/plugins/<name>/，由 plugin-loader 统一加载。
// 开关配置：data/plugins.json（不存在 = 全部启用）
// ============================================================
const fs = require('fs');
const path = require('path');
const config = require('./config');
const createUtils = require('./utils');
const createModelsService = require('./models-service');
const createSkillService = require('./skill-service');
const createLlm = require('./llm');
const createAgentService = require('./agent-service');
const createNodeService = require('./node-service');
const createHttpRoutes = require('./http-routes');
const createWsHandler = require('./ws-handler');
const ttsService = require('./tts-service');
const terminalService = require('./terminal-service');
const store = require('../store');
const { createPluginLoader } = require('./plugin-loader');
const createStoreV2 = require('../store-v2');
const createIntegrations = require('./integrations');
const createMcpClient = require('./mcp-client');
const createCommandRegistry = require('./command-registry');

// 读取前端单页，注入运行时鉴权令牌（模板标记 __NOVA_TOKEN__）
// 每次启动生成一个版本号，注入到 CSS/JS 引用（?v=...）强制刷新 WebView 缓存。
// 模板按请求实时读盘：改前端 HTML 即时生效，不必重启服务；读失败时沿用上一份可用模板。
const buildVer = Date.now().toString(36);
let cachedIndexHtml = '';
// 只有本机请求才把令牌写进页面。监听 0.0.0.0 给手机/局域网用时，
// 若对任何来源都注入令牌，等于「谁能连上端口谁就拿到终端和文件读写权限」——
// 令牌形同虚设。非本机请求注入空串，前端再从 URL 的 ?token= 取。
function isLoopback(req) {
  const a = (req && req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function getIndexHtml(req) {
  try {
    cachedIndexHtml = fs.readFileSync(config.webDir + '/index.html', 'utf8')
      .replace('__NOVA_TOKEN__', isLoopback(req) ? config.authToken : '')
      .replace(/__NOVA_VER__/g, buildVer);
  } catch (e) {
    if (!cachedIndexHtml) console.log('[nova] 读取 index.html 失败:', e.message);
  }
  return cachedIndexHtml;
}
getIndexHtml({ socket: { remoteAddress: '127.0.0.1' } });
console.log('[nova] 前端构建版本:', buildVer);

// ===== 核心骨架装配 =====
const utils = createUtils(config);
const models = createModelsService(config);
const skills = createSkillService({ config, utils });
const llm = createLlm(config);
const nodes = createNodeService({ config, store, models, utils });
const storeV2 = createStoreV2({ store, config, models });
const agents = createAgentService({ config, store, storeV2, models, skills, utils, nodeService: nodes, broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} } });
const terminal = terminalService(config);

// 执行器可用性探测：路由前过滤掉没装的 agent。
// 不这么做的话，「看下桌面文件」这类命中运维关键词的请求会被派给未安装的 hermes，
// 用户只看到一行 spawn ENOENT，任务直接死掉。
const createAgentAvailability = require('./agent-availability');
const availability = createAgentAvailability({ config, utils, nodeService: nodes });

// wsHandler 需要 agents；tasks 插件需要 broadcast（wsHandler 提供）→ 先建 wsHandler，
// 但 wsHandler 又要 planner/orchestrator（由插件化的核心服务提供）…
// 保持简单：planner/orchestrator 目前仍是核心装配的一部分，后续批次再插件化。
const createPlanner = require('./planner');
const createOrchestrator = require('./orchestrator');
const planner = createPlanner({ models, llm, isAgentAvailable: id => availability.isAvailable(id) });
const orchestrator = createOrchestrator({ models, llm, agents, store, utils, safeSend: utils.safeSend });

const wsHandler = createWsHandler({ config, store, models, skills, planner, agents, tasks: null, llm, utils, terminal, orchestrator, availability });

// ===== 插件加载 =====
const pluginsHub = createPluginLoader({
  config, store, models, agents, skills, llm, utils, terminal,
  broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} },
});
pluginsHub.loadAll();

// 集成配置 / MCP 真连 / 命令注册表：命令面板里的后端动作都从这里出
const integrations = createIntegrations({ config });
const mcp = createMcpClient({ config, integrations });
const commands = createCommandRegistry({ config, store, storeV2, plugins: pluginsHub, agents, integrations, mcp });
const mcpScaffold = require('./mcp-scaffold')({ config });

// http-routes 需要 indexHtml + tts + nodes + pluginsHub
const httpServer = createHttpRoutes({ config, store, storeV2, models, skills, utils, agents, commands, integrations, mcp, mcpScaffold, getIndexHtml, tts: ttsService, nodes, llm, plugins: pluginsHub, availability, broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} } });
wsHandler.setPlugins && wsHandler.setPlugins(pluginsHub);

wsHandler.attachWss(httpServer);
nodes.attach(httpServer);

httpServer.listen(config.listenPort, config.listenHost, () => {
  console.log(`[nova] Nova 工作台已启动 at http://${config.listenHost}:${config.listenPort}`);
  console.log(`[nova] 模型池: ${models.listPublic().map(m => m.id).join(', ')}`);
  console.log(`[nova] agent: codex=${config.codexBin} hermes=${config.hermesBin}`);
  // 预热可用性缓存（异步，不挡启动）：之后路由才能同步判断该派给谁
  availability.warm().then(s => {
    for (const [id, v] of Object.entries(s)) {
      console.log(`[nova] 执行器 ${id}: ${v.ok ? '可用 ' + (v.version || '') : '不可用（' + (v.reason || '未知') + '）'}`);
    }
  }).catch(() => {});
  // 内核入口打出来。这条日志救命：曾经出现"可用性探测全绿、一点就 WinError 5"，
  // 原因就是入口指向了执行被拒的 .venv 垫片；有了 how 一眼能看出用的是哪条路。
  try {
    const e = require('./kernel-entry').kernelEntry();
    console.log(`[nova] kernel: ${e.bin} ${e.args.join(' ')}  (via ${e.how})`);
  } catch {}
});

// ===== 重启完成报备：交接式重启后，新壳检查 pending 标记，在原会话里补一条"重启完成" =====
(function reportRestartDone() {
  const markerFile = path.join(config.dataDir, 'restart-pending.json');
  try {
    const m = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    fs.unlinkSync(markerFile);
    if (!m || !m.convId || Date.now() - (m.ts || 0) > 180000) { // 不是 3 分钟内的重启，忽略
      // 计划任务拉的壳若错过窗口，也要清掉一次性任务，避免下次误触发
      // 仅在显式启用计划任务方案时才清理；否则不碰 schtasks.exe（受限环境会连进程一起终止）
      if (process.platform === 'win32' && process.env.NOVA_USE_SCHTASKS === '1') { try { require('child_process').exec('schtasks /Delete /F /TN NovaRespawn', { stdio: 'ignore' }); } catch {} }
      return;
    }
    store.appendMessage(m.convId, {
      role: 'assistant',
      content: '✅ 工作台已重启完成，配置已生效。本轮对话因重启中断，如需继续直接说。',
      at: Date.now(), model: (models.listPublic()[0] || {}).id || 'system', mode: 'system', rc: 0,
    });
    const notif = store.addNotification('system', '重启完成', '工作台已重启，配置已生效', m.convId);
    try { wsHandler.broadcast({ type: 'notify', notif }); } catch {}
    // 消息本体也推给前端，当前会话视图实时可见（不只是通知角标）
    try {
      wsHandler.broadcast({
        type: 'chat_msg', convId: m.convId, role: 'assistant',
        text: '✅ 工作台已重启完成，配置已生效。本轮对话因重启中断，如需继续直接说。',
        model: 'system', mode: 'system',
      });
    } catch {}
    console.log('[nova] 重启完成已报备到会话 ' + m.convId);
    // 清理一次性计划任务（报备完成，NovaRespawn 的使命结束）；未启用该方案时不调用
    if (process.platform === 'win32' && process.env.NOVA_USE_SCHTASKS === '1') { try { require('child_process').exec('schtasks /Delete /F /TN NovaRespawn', { stdio: 'ignore' }); } catch {} }
  } catch {}
})();
