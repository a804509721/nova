// ============================================================
// Nova — 应用入口
// 装配所有模块（依赖注入），读取 index.html 并注入鉴权令牌，
// 启动 HTTP + WebSocket 服务
// ============================================================
const fs = require('fs');
const config = require('./config');
const createUtils = require('./utils');
const createModelsService = require('./models-service');
const createSkillService = require('./skill-service');
const createLlm = require('./llm');
const createPlanner = require('./planner');
const createOrchestrator = require('./orchestrator');
const createAgentService = require('./agent-service');
const createNodeService = require('./node-service');
const createTaskService = require('./task-service');
const createCronService = require('./cron-service');
const createLongrunService = require('./longrun-service');
const createHttpRoutes = require('./http-routes');
const createWsHandler = require('./ws-handler');
const ttsService = require('./tts-service');
const createTerminalService = require('./terminal-service');
const store = require('../store');

// 读取前端单页，注入运行时鉴权令牌（占位符 __ZHIXING_TOKEN__）
// 每次启动生成一个版本号，注入到 CSS/JS 引用（?v=...）强制刷新 WebView 缓存
let indexHtml = '';
const buildVer = Date.now().toString(36);
try { indexHtml = fs.readFileSync(config.webDir + '/index.html', 'utf8'); } catch (e) { console.log('[nova] 读取 index.html 失败:', e.message); }
indexHtml = indexHtml.replace('__ZHIXING_TOKEN__', config.authToken);
indexHtml = indexHtml.replace(/__ZHIXING_VER__/g, buildVer);
console.log('[nova] 前端构建版本:', buildVer);

// ===== 依赖注入装配 =====
const utils = createUtils(config);
const models = createModelsService(config);
const skills = createSkillService({ config, utils });
const llm = createLlm(config);
const planner = createPlanner({ models, llm });
const nodes = createNodeService({ config, store, models, utils });
const agents = createAgentService({ config, store, models, skills, utils, nodeService: nodes });
// 编排内核：依赖 agents(可执行) + llm(可用大脑拆解/汇总) + utils.safeSend(流式汇报)
const orchestrator = createOrchestrator({ models, llm, agents, store, utils, safeSend: utils.safeSend });
const terminal = createTerminalService(config);

// 后台任务服务：tasks 依赖 wsHandler.broadcast（循环依赖），先建 wsHandler 再填 tasks
let tasksSvc = null;
const tasksProxy = {
  enqueue: (...a) => tasksSvc.enqueue(...a),
  cancel: (...a) => tasksSvc.cancel(...a),
  remove: (...a) => tasksSvc.remove(...a),
  retry: (...a) => tasksSvc.retry(...a),
  listTasks: (...a) => tasksSvc.listTasks(...a),
  getTask: (...a) => tasksSvc.getTask(...a),
};
// 定时任务服务：同样由 wsHandler 装配后惰性填充
let cronRef = null;
const cronProxy = {
  list: (...a) => cronRef.list(...a),
  create: (...a) => cronRef.create(...a),
  update: (...a) => cronRef.update(...a),
  remove: (...a) => cronRef.remove(...a),
};
const longrunProxy = {}; // 长跑服务：wsHandler 之后再实例化，先占位给 http-routes
const httpServer = createHttpRoutes({ config, store, models, skills, tasks: tasksProxy, cron: cronProxy, utils, indexHtml, tts: ttsService, nodes, llm, longrun: longrunProxy });
const wsHandler = createWsHandler({ config, store, models, skills, planner, agents, tasks: tasksProxy, llm, utils, terminal, orchestrator });
tasksSvc = createTaskService({ config, store, models, agents, llm, broadcast: wsHandler.broadcast });
wsHandler.setTasks && wsHandler.setTasks(tasksSvc);
cronRef = createCronService({ store, tasks: tasksSvc });
// 长跑模式：目标驱动多轮自主运转（自主 commit + 报备），HTTP API 在 /api/longrun/*
const longrunBroadcastWs = { readyState: 1, send: str => { try { wsHandler.broadcast(JSON.parse(str)); } catch {} } };
Object.assign(longrunProxy, createLongrunService({ config, store, agents, models, utils, broadcastWs: longrunBroadcastWs }));

wsHandler.attachWss(httpServer);
nodes.attach(httpServer);

httpServer.listen(config.listenPort, config.listenHost, () => {
  console.log(`[nova] Nova 工作台已启动 at http://${config.listenHost}:${config.listenPort}`);
  console.log(`[nova] 模型池: ${models.listPublic().map(m => m.id).join(', ')}`);
  console.log(`[nova] agent: codex=${config.codexBin} hermes=${config.hermesBin}`);
});