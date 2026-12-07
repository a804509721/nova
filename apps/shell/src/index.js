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
const { createLogger } = require('./logger');

// ===== 观测层：必须在装配其他模块之前装好 =====
// 顺序有讲究：日志先接（后面任何一条 console 都落盘），
// 崩溃守卫再装（装配期抛错也要留现场）。
// 以前这两件事都没做：data/nova-err.log 永远是 0 字节，
// 崩了只能靠"用户当时在干什么"反推。
const logger = createLogger({ logDir: path.join(config.dataDir, 'logs') });
logger.teeConsole();
const crashGuard = require('./crash-guard').install({ config, logger });
// 启动时间戳：/api/health 用它算 uptime，判断"是不是刚被重启过"
const startedAt = Date.now();
console.log('[nova] 日志落盘:', path.join(config.dataDir, 'logs'));
const prevExit = crashGuard.readLastExit();
if (prevExit && prevExit.reason && prevExit.code) {
  // 上次不是干净退出的，启动第一句话就说清楚，省得再去翻文件
  console.log(`[nova] 上次退出：code=${prevExit.code} at=${prevExit.at} reason=${prevExit.reason}`);
}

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

// ===== G5-M1.5 崩溃上报：上次异常退出 → 通知中心 =====
// crash-guard 在 install() 时已写本次启动序号；detectPreviousCrash 用它判定
// 上一次运行是否有退出记录（SIGKILL/断电没有），以及退出码是否异常。
try {
  const prev = crashGuard.detectPreviousCrash();
  if (prev && prev.crashed) {
    const e = prev.prevExit || {};
    const when = String(e.at || '').replace('T', ' ').slice(0, 19);
    const body = e.reason
      ? `上次运行于 ${when} 结束（${prev.kind}，code=${e.code}）。本次启动已自动接管。`
      : '上次运行被强杀或断电（无退出记录）。本次启动已自动接管。';
    store.addNotification('system', 'Nova 异常退出已自动恢复', body, null);
    console.log('[nova] 崩溃上报: ' + body);
  }
} catch {}
const { createPluginLoader } = require('./plugin-loader');
const createStoreV2 = require('../store-v2');
const createIntegrations = require('./integrations');
const createMcpClient = require('./mcp-client');
const createCommandRegistry = require('./command-registry');

// 读取前端单页，注入运行时鉴权令牌（模板标记 __NOVA_TOKEN__）
// 每次启动生成一个版本号，注入到 CSS/JS 引用（?v=...）强制刷新 WebView 缓存。
// 模板按请求实时读盘：改前端 HTML 即时生效，不必重启服务；读失败时沿用上一份可用模板。
// 版本号 = 前端目录里最新的 mtime（每次请求现算）。
// 原来是启动时算一次：改了 CSS/JS 不重启服务，?v= 就不变 —— 浏览器拿着旧缓存，
// 用户看到的就是「改了跟没改一样」。现在只要盘上文件动过，引用就换，刷新即生效。
function computeBuildVer() {
  try {
    let max = 0;
    const walk = (dir, depth) => {
      if (depth > 3) return;
      for (const name of fs.readdirSync(dir)) {
        if (name === 'vendor') continue;
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full, depth + 1);
        else if (/\.(css|js|html)$/.test(name)) max = Math.max(max, st.mtimeMs);
      }
    };
    walk(config.webDir, 0);
    return max ? Math.floor(max).toString(36) : Date.now().toString(36);
  } catch { return Date.now().toString(36); }
}
let buildVer = computeBuildVer();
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
    buildVer = computeBuildVer();
    cachedIndexHtml = fs.readFileSync(config.webDir + '/index.html', 'utf8')
      .replace('__NOVA_TOKEN__', isLoopback(req) ? config.authToken : '')
      // 只有真配了登录邮箱才让首页跳登录页。没配时跳转会把远程用户
      // 踢到"未启用"的页，等于把自己锁在外面。
      .replace('__NOVA_LOGIN_ON__', config.loginEmail ? '1' : '0')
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
const agents = createAgentService({ config, store, storeV2, models, skills, utils, nodeService: nodes, broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} }, getLiveWs: () => { try { return wsHandler.getLiveWs(); } catch { return null; } } });
const terminal = terminalService(config);

// 崩溃现场快照：崩的那一刻正在跑什么，比 stack 更有用
crashGuard.setSnapshot(() => {
  const out = { port: config.listenPort, project: process.cwd() };
  try { out.running = (agents.getRunning ? agents.getRunning() : []).map((r) => ({ convId: r.convId, model: r.model, elapsed: r.elapsed })); } catch {}
  try { out.kernel = agents.kernelStats ? agents.kernelStats() : null; } catch {}
  return out;
});

// 执行器可用性探测：路由前过滤掉不通的执行器。
// 不这么做的话，请求会被派给一条不通的路，用户只看到一行 spawn ENOENT。
const createAgentAvailability = require('./agent-availability');
const availability = createAgentAvailability({ config, nodeService: nodes });

// wsHandler 需要 agents；tasks 插件需要 broadcast（wsHandler 提供）→ 先建 wsHandler，
// 但 wsHandler 又要 planner/orchestrator（由插件化的核心服务提供）…
// 保持简单：planner/orchestrator 目前仍是核心装配的一部分，后续批次再插件化。
const createPlanner = require('./planner');
const createOrchestrator = require('./orchestrator');
const planner = createPlanner({ models, llm, isAgentAvailable: id => availability.isAvailable(id) });
const orchestrator = createOrchestrator({ models, llm, agents, store, utils, safeSend: utils.safeSend });

// 注意：本文件在 src/ 内，配对模块同目录，写 './src/pairing' 会解析成 src/src/pairing 而启动即崩
const { createPairing } = require('./pairing');
const pairing = createPairing({ dataDir: config.dataDir });
// 这三个模块 00:41 那批只加了调用没加 require，导致启动即 ReferenceError → systemd 崩溃循环
const { createArtifacts } = require('./artifacts');
const { createMedia } = require('./media');
const { createMeetings } = require('./meetings');
const artifacts = createArtifacts({ dataDir: config.dataDir });
const media = createMedia({ dataDir: config.dataDir });
const meetings = createMeetings({ dataDir: config.dataDir });

const wsHandler = createWsHandler({ config, store, models, skills, planner, agents, tasks: null, llm, utils, terminal, orchestrator, availability, getBuildVer: () => buildVer, pairing, media });

// ===== 微信通道（扫码登录后自动启动，没登录就静默不启）=====
// 放在 wsHandler 之后：通道要用 agents.startRun，而它的事件流走 safeSend，
// 与网页端共用同一条链路，不需要第二套执行代码。
let weixinChannel = null;
try {
  const createWeixinChannel = require('./channels/weixin');
  weixinChannel = createWeixinChannel({ config, store, storeV2, models, agents, log: console.log });
  weixinChannel.start();
  // 让通道也能看见广播：重启后网页里跑完的那轮，要能推回微信
  // （agent-service 的 broadcast 是 obj => wsHandler.broadcast(obj) 的闭包，这里包一层即可）
  const _broadcastRaw = wsHandler.broadcast.bind(wsHandler);
  wsHandler.broadcast = (obj) => {
    try { weixinChannel.onBroadcast && weixinChannel.onBroadcast(obj); } catch {}
    return _broadcastRaw(obj);
  };
} catch (e) {
  console.log('[weixin] 通道初始化失败:', e.message);
}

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
const httpServer = createHttpRoutes({ config, store, storeV2, models, skills, utils, agents, commands, integrations, mcp, mcpScaffold, getIndexHtml, tts: ttsService, nodes, llm, plugins: pluginsHub, availability, pairing, artifacts, media, meetings, broadcast: obj => { try { wsHandler.broadcast(obj); } catch {} }, crashGuard, logger, startedAt });
wsHandler.setPlugins && wsHandler.setPlugins(pluginsHub);

wsHandler.attachWss(httpServer);
nodes.attach(httpServer);

// ===== 监听（端口被占用自动避让）=====
// 之前端口被占就直接抛 EADDRINUSE 退出：新人机器上 53888 被别的服务占了，
// 他只看到一段英文堆栈，不知道该改哪个环境变量。
// 现在依次试 +1…+20，成功后把真实端口写回 config.listenPort ——
// CORS 白名单、/api/health、host 推导都读这个字段，不回写就会拼出错误的地址。
const MAX_PORT_TRIES = 20;
const basePort = config.listenPort; // 基准端口，避让只在它之上加偏移
let portOffset = 0;
let readyFired = false;

function onReady() {
  console.log(`[nova] Nova 工作台已启动 at http://${config.listenHost}:${config.listenPort}`);
  console.log(`[nova] 模型池: ${models.listPublic().map(m => m.id).join(', ')}`);
  // 只报真实存在的两条路。原来这里打印 codex=/hermes= 的 bin 路径，
  // 那两条执行路径已经删了，日志再提它们等于每天在启动日志里说谎。
  console.log(`[nova] 执行器: nova-kernel（本地内核）+ node（远程节点，${process.env.NOVA_NODE_TOKEN ? '已配置令牌' : '未配置令牌/通道关闭'}）`);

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
}

function startListen() {
  const port = basePort + portOffset;
  const onError = err => {
    httpServer.removeListener('error', onError);
    if (err && err.code === 'EADDRINUSE' && portOffset < MAX_PORT_TRIES) {
      portOffset++;
      console.log(`[nova] 端口 ${port} 已被占用，试 ${basePort + portOffset} …`);
      setTimeout(startListen, 0);
      return;
    }
    console.error('[nova] 启动失败:', (err && err.message) || err);
    process.exit(1);
  };
  httpServer.once('error', onError);
  httpServer.listen(port, config.listenHost, () => {
    httpServer.removeListener('error', onError);
    // 同一个 server 对象连续 listen 时，Node 会把上一次失败的 listening 回调
    // 留在 _listeningCallbacks 里一起执行 —— 不管的话 onReady 会跑两遍、
    // 而且第一遍印的还是旧端口（开始那版就踩了这一下）。
    if (readyFired) return;
    readyFired = true;
    // 真实端口从 address() 取，别信传进去的参数
    const actual = (httpServer.address() || {}).port || port;
    if (actual !== basePort) console.log(`[nova] 端口已避让：${basePort} → ${actual}（可用 NOVA_PORT 固定）`);
    config.listenPort = actual; // 回写，后续拼地址/健康检查/CORS 都读它
    onReady();
  });
}
startListen();

// ===== 重启完成报备 + 自动续跑排队 =====
// 交接文件是一个小状态机：
//   pending        —— 旧壳重启前写入（含被中断的 resumePrompt）
//   resume_queued  —— 本壳报备完成后写回，等前端重连发 running 时由 ws-handler 触发续跑
//   resumed        —— 续跑已发出；若续跑轮又重启，新壳读到 attempt>=1 便不再排队，防死循环
(function reportRestartDone() {
  const markerFile = path.join(config.dataDir, 'restart-pending.json');
  try {
    const m = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    if (!m || !m.convId || Date.now() - (m.ts || 0) > 180000) { // 不是 3 分钟内的重启，忽略
      try { fs.unlinkSync(markerFile); } catch {}
      if (process.platform === 'win32' && process.env.NOVA_USE_SCHTASKS === '1') { try { require('child_process').exec('schtasks /Delete /F /TN NovaRespawn', { stdio: 'ignore' }); } catch {} }
      return;
    }
    const attempt = Number(m.resumeAttempt) || 0;
    const canResume = !!m.resumePrompt && attempt < 1;
    // 排队续跑：写回 phase=resume_queued，ws-handler 在前端 running 消息里接手。
    // 没有可续内容（如手动重启、重试上限）则删掉 marker，只报备。
    try {
      if (canResume) utils.writeJson(markerFile, { ...m, phase: 'resume_queued', queuedAt: Date.now() });
      else fs.unlinkSync(markerFile);
    } catch {}

    const doneText = canResume
      ? '✅ 工作台已重启完成，配置已生效。正在自动接着把刚才的话说完…'
      : '✅ 工作台已重启完成，配置已生效。';
    store.appendMessage(m.convId, {
      role: 'assistant', content: doneText,
      at: Date.now(), model: (models.listPublic()[0] || {}).id || 'system', mode: 'system', rc: 0,
    });
    const notif = store.addNotification('system', '重启完成', '工作台已重启，配置已生效', m.convId);
    try { wsHandler.broadcast({ type: 'notify', notif }); } catch {}
    try {
      wsHandler.broadcast({
        type: 'chat_msg', convId: m.convId, role: 'assistant',
        text: doneText, model: 'system', mode: 'system',
      });
    } catch {}
    console.log('[nova] 重启完成已报备到会话 ' + m.convId + (canResume ? '（续跑已排队）' : ''));
    // 只在微信里聊的用户：报备与续跑结果都得推到微信，否则他那边就是一片安静
    try {
      if (weixinChannel && weixinChannel.notifyPeer) {
        weixinChannel.notifyPeer(m.convId, doneText);
        if (canResume && weixinChannel.mirrorConv) weixinChannel.mirrorConv(m.convId);
      }
    } catch {}
    // 浏览器不回来（或用户根本只开着微信）时，6 秒后服务端自己接手续跑。
    // takePendingResume 是幂等的（只认 phase==='resume_queued' 一次），不会和前端重复跑。
    if (canResume) {
      setTimeout(() => {
        try {
          if (typeof wsHandler.resumePending === 'function' && wsHandler.resumePending()) {
            console.log('[nova] 没有客户端接手，服务端自己续跑会话 ' + m.convId);
          }
        } catch {}
      }, 6000);
    }
    if (process.platform === 'win32' && process.env.NOVA_USE_SCHTASKS === '1') { try { require('child_process').exec('schtasks /Delete /F /TN NovaRespawn', { stdio: 'ignore' }); } catch {} }
  } catch {}
})();
