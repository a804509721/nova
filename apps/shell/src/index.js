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

// 读取前端单页，注入运行时鉴权令牌（占位符 __ZHIXING_TOKEN__）
// 每次启动生成一个版本号，注入到 CSS/JS 引用（?v=...）强制刷新 WebView 缓存
let indexHtml = '';
const buildVer = Date.now().toString(36);
try { indexHtml = fs.readFileSync(config.webDir + '/index.html', 'utf8'); } catch (e) { console.log('[nova] 读取 index.html 失败:', e.message); }
indexHtml = indexHtml.replace('__ZHIXING_TOKEN__', config.authToken);
indexHtml = indexHtml.replace(/__ZHIXING_VER__/g, buildVer);
console.log('[nova] 前端构建版本:', buildVer);

// ===== 核心骨架装配 =====
const utils = createUtils(config);
const models = createModelsService(config);
const skills = createSkillService({ config, utils });
const llm = createLlm(config);
const nodes = createNodeService({ config, store, models, utils });
const agents = createAgentService({ config, store, models, skills, utils, nodeService: nodes, broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} } });
const terminal = terminalService(config);

// wsHandler 需要 agents；tasks 插件需要 broadcast（wsHandler 提供）→ 先建 wsHandler，
// 但 wsHandler 又要 planner/orchestrator（由插件化的核心服务提供）…
// 保持简单：planner/orchestrator 目前仍是核心装配的一部分，后续批次再插件化。
const createPlanner = require('./planner');
const createOrchestrator = require('./orchestrator');
const planner = createPlanner({ models, llm });
const orchestrator = createOrchestrator({ models, llm, agents, store, utils, safeSend: utils.safeSend });

const wsHandler = createWsHandler({ config, store, models, skills, planner, agents, tasks: null, llm, utils, terminal, orchestrator });

// ===== 插件加载 =====
const pluginsHub = createPluginLoader({
  config, store, models, agents, skills, llm, utils, terminal,
  broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} },
});
pluginsHub.loadAll();

// http-routes 需要 indexHtml + tts + nodes + pluginsHub
const httpServer = createHttpRoutes({ config, store, models, skills, utils, indexHtml, tts: ttsService, nodes, llm, plugins: pluginsHub, broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} } });
wsHandler.setPlugins && wsHandler.setPlugins(pluginsHub);

wsHandler.attachWss(httpServer);
nodes.attach(httpServer);

httpServer.listen(config.listenPort, config.listenHost, () => {
  console.log(`[nova] Nova 工作台已启动 at http://${config.listenHost}:${config.listenPort}`);
  console.log(`[nova] 模型池: ${models.listPublic().map(m => m.id).join(', ')}`);
  console.log(`[nova] agent: codex=${config.codexBin} hermes=${config.hermesBin}`);
});

// ===== 重启完成报备：交接式重启后，新壳检查 pending 标记，在原会话里补一条"重启完成" =====
(function reportRestartDone() {
  const markerFile = path.join(config.dataDir, 'restart-pending.json');
  try {
    const m = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    fs.unlinkSync(markerFile);
    if (!m || !m.convId || Date.now() - (m.ts || 0) > 120000) return; // 不是 2 分钟内的重启，忽略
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
  } catch {}
})();
