// ============================================================
// Nova — HTTP 路由层
// 只做分发：解析请求 → 调用 store / models / skills 服务 → JSON 响应
// 依赖注入：factory({ config, store, models, skills, utils, getIndexHtml }) → httpServer
// ============================================================
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveInside } = require('./path-guard');
const { readIdentityRaw, saveIdentity } = require('./memory-files');
const ckpt = require('./checkpoint-store');
const { isResumeContinuing } = require('./restart-resume');
const createOnboarding = require('./onboarding');
const createAssistantChat = require('./assistant-chat');
const createEmailAuth = require('./email-auth');

module.exports = function createHttpRoutes({ config, store, storeV2, models, skills, utils, agents, commands, integrations, mcp, mcpScaffold, getIndexHtml, indexHtml, tts, nodes, llm, plugins, availability, pairing, artifacts, media, meetings, broadcast, crashGuard, logger, startedAt }) {
  const { readBody, qp, json, readJson, writeJson } = utils;

  // ---- 产物预览链接（签名，不用主令牌）----------------------------------
  // 产物要能被浏览器直接打开，但顶层导航带不了 x-nova-token 请求头。以前只能把
  // 主令牌塞进 ?token=，等于每发一次链接就泄露一次主令牌。改成对「绝对路径 + 过期
  // 时间」签一个签名：链接只能读这一个文件，过期自动失效。
  function fileRoots() {
    return [
      process.env.NOVA_WORKSPACE,
      path.resolve(__dirname, '../../..'),
      config.defaultProject,
      config.dataDir,
      process.cwd(),
    ].filter(Boolean).map((p) => path.resolve(p));
  }
  /* 相对路径要「每个根都试一遍，谁存在用谁」。
     这里曾经只有一个基准：/api/raw 按工作区（<repo>/workspace）解析，
     /api/files/download 按仓库根（<repo>）解析 —— 于是同一个 `media/x.mp4`
     一条能读到、另一条 404，表现就是 send_file 的卡片画出来了、点开却打不开。
     两个基准都是对的：模型嘴里的 `pages/x.html` 相对仓库根，
     而它口中的 `media/x.mp4` 往往相对工作区。存在性判断才是可靠的裁判。 */
  function resolveAllowedFile(raw) {
    if (!raw) return '';
    const roots = fileRoots();
    const inside = (p) => roots.some((r) => p === r || p.startsWith(r + path.sep));
    const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
    if (path.isAbsolute(raw)) {
      const a = path.resolve(raw);
      return inside(a) && isFile(a) ? a : '';
    }
    let fallback = '';
    for (const r of roots) {
      const a = path.resolve(r, raw);
      if (!inside(a)) continue;
      if (isFile(a)) return a;
      if (!fallback) fallback = a;   // 记下第一个合法候选，用于区分 403 和 404
    }
    return fallback && isFile(fallback) ? fallback : '';
  }
  /* 区分「越界」和「不存在」：越界要 403，找不到要 404。
     resolveAllowedFile 一律返回 ''，直接把两者都报成 403 会让「文件没了」
     看起来像「没权限」，排查时南辕北辙。 */
  function resolveAllowedFileWhy(raw) {
    const abs = resolveAllowedFile(raw);
    if (abs) return { abs };
    if (!raw) return { error: '缺少 path 参数' };
    const roots = fileRoots();
    const inside = (p) => roots.some((r) => p === r || p.startsWith(r + path.sep));
    if (path.isAbsolute(raw)) {
      return { error: inside(path.resolve(raw)) ? '文件不存在' : '路径不在允许范围内' };
    }
    const anyInside = roots.some((r) => inside(path.resolve(r, raw)));
    return { error: anyInside ? '文件不存在' : '路径不在允许范围内' };
  }
  function previewSig(abs, exp) {
    return crypto.createHmac('sha256', String(config.authToken || 'nova'))
      .update(abs + '|' + exp).digest('hex').slice(0, 32);
  }
  const PREVIEW_MIME = {
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.pdf': 'application/pdf', '.mp4': 'video/mp4',
  };

  /* 带 Range 的文件流 —— 视频能不能播、能不能拖进度条全靠它。
     以前这几处文件路由（/api/raw、/api/files/preview、/api/files/download、/uploads/）
     全是 createReadStream 从头灌到尾：不回 Accept-Ranges、也不认 Range 头。
     Chrome 上表现是进度条拖不动、seek 后一直转圈；Safari 直接拒绝播放。
     同一个文件「有时候刷新一下就好了」多半就是这个 —— 重开请求时整段重新下，
     恰好从头顺序读到尾，看起来就正常了。 */
  function sendFileRange(req, res, abs, opts) {
    const options = opts || {};
    let st;
    try { st = fs.statSync(abs); } catch { if (!res.headersSent) res.writeHead(404); res.end('not found'); return; }
    if (!st.isFile()) { res.writeHead(400); res.end('not a file'); return; }
    const size = st.size;
    const base = Object.assign({
      'Content-Type': options.mime || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    }, options.headers || {});
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    if (m && (m[1] || m[2])) {
      let start = m[1] === '' ? null : Number(m[1]);
      let end = m[2] === '' ? null : Number(m[2]);
      if (start === null) { start = Math.max(0, size - end); end = size - 1; }   // bytes=-500
      else if (end === null || end >= size) end = size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes' });
        res.end();
        return;
      }
      res.writeHead(206, Object.assign({}, base, {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
        'Content-Length': end - start + 1,
      }));
      const rs = fs.createReadStream(abs, { start, end });
      rs.on('error', () => { try { res.destroy(); } catch {} });
      rs.pipe(res);
      return;
    }
    res.writeHead(200, Object.assign({}, base, { 'Content-Length': size }));
    const rs = fs.createReadStream(abs);
    rs.on('error', () => { try { res.destroy(); } catch {} });
    rs.pipe(res);
  }

  // 首次启动引导：新用户没有 models.json，需要一个不拦路的入口把模型/称呼配上
  const onboarding = createOnboarding({ config, models, llm, saveIdentity, osHomedir: () => os.homedir(), currentProjectRoot });
  // Webhook 入口：外部系统推消息进会话（自带令牌，见 hooks.js 注释）
  const hooks = require('./hooks').createHooks({ config, store, models, agents, log: console.log });
  const assistantChat = createAssistantChat({ config, models, llm });
  // 邮箱验证码登录：收件邮箱写死，没配就不启用（publicConfig().enabled=false）
  const emailAuth = createEmailAuth({ config, logger: console });
  // 对外 LLM 网关（octopus 协议端点 /v1/chat/completions + /v1/messages）
  const createGatewayEndpoints = require('./gateway-endpoints');
  let gw = null;
  if (config.gatewayEnabled && llm) { gw = createGatewayEndpoints({ config, models, llm }); console.log('[nova] 对外网关已启用 (OpenAI /v1/chat/completions + Anthropic /v1/messages)'); }

  // 当前项目根目录（文件 API 的工作区根，随当前项目切换）
  function currentProjectRoot() {
    const { current, projects } = store.listProjects();
    const cur = projects.find(p => p.id === current);
    if (!cur) return config.defaultProject;
    return path.join(config.defaultProject, cur.dir || cur.id);
  }
  // 项目内路径安全解析（禁止越界到当前项目根之外，规则见 path-guard.js）
  function projectResolve(p) {
    return resolveInside(currentProjectRoot(), p);
  }

  // ---- 鉴权与跨站防护 --------------------------------------------------
  // 静态资源与首页放行（首页注入 token，浏览器拿到后由 api.js 带在请求头里）。
  // preview.html 是纯静态的设计系统预览页（无数据、无接口），和 promo/report 同类，一并放行。
  // chat-layout.html 是布局 fixture：死的示例消息 + 真实 CSS，给"改完到底对没对齐"
  // 一个可截图、可量像素的靶子（同样不碰任何接口）。
  // /v1/* 走网关自己的 GATEWAY_TOKEN 校验，不走这里。
  const STATIC_PREFIXES = ['/css/', '/js/', '/vendor/', '/uploads/', '/assets/'];
  // persona-plan.html 是纯静态计划页（无数据、无接口），同上。
  // catchup-plan.html 是「追赶与超越计划 · 人格优先」的静态版（带实测状态列），同上。
  const PUBLIC_PAGES = new Set(['/', '/login.html', '/m.html', '/index.html', '/promo.html', '/report.html', '/preview.html', '/chat-layout.html', '/persona-plan.html', '/catchup-plan.html']);
  // 手机端要能不加令牌访问的两个接口：领取配对码、以及配对页本身
  // 登录端点也必须公开：没令牌的人才需要登录，加了鉴权就死锁了。
  const PUBLIC_API = new Set(['/api/pair/claim', '/api/auth/config', '/api/auth/send-code', '/api/auth/verify', '/api/files/preview']);
  function isPublicPath(p) {
    return PUBLIC_PAGES.has(p) || PUBLIC_API.has(p) || STATIC_PREFIXES.some(x => p.startsWith(x));
  }
  function allowedOrigin(origin) {
    if (!origin) return true; // 无 Origin：同源请求或非浏览器客户端
    const list = config.allowedOrigins || [];
    if (list.includes(origin)) return true;
    const sameHost = [
      'http://127.0.0.1:' + config.listenPort,
      'http://localhost:' + config.listenPort,
      'http://' + (config.listenHost || '127.0.0.1') + ':' + config.listenPort,
    ];
    return sameHost.includes(origin);
  }
  function requestToken(req) {
    const h = req.headers || {};
    if (h['x-nova-token']) return String(h['x-nova-token']);
    const a = h.authorization || '';
    if (/^Bearer\s+/i.test(a)) return a.replace(/^Bearer\s+/i, '').trim();
    try { return new URL(req.url, 'http://localhost').searchParams.get('token') || ''; }
    catch { return ''; }
  }
  // 健康检查放行给本机：守护进程/桌面端探活时手里不一定有令牌，
  // 而"能连上 127.0.0.1 端口"本身就已经是本机权限了。
  function isLoopbackReq(req) {
    const a = (req.socket && req.socket.remoteAddress) || '';
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  }

  // 包一层统一兜底：任何一个路由里的同步抛错都不许拖垮整个工作台进程
  async function handle(req, res) {
    const origin = req.headers.origin;
    if (origin && !allowedOrigin(origin)) {
      json(res, 403, { error: '跨站来源不被允许' });
      return;
    }
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-nova-token');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const urlPath = req.url.split('?')[0];
    const method = req.method;

    // ===== Webhook 入口（自带令牌，先于外壳鉴权）=====
    // 外部系统不该持有工作台主令牌：漏一个就等于把重启/终端/文件接口交出去。
    if (urlPath.startsWith('/api/hooks/') && method === 'POST') {
      const given = urlPath.slice('/api/hooks/'.length);
      if (!hooks.checkToken(given)) { json(res, 401, { error: 'webhook 令牌无效' }); return; }
      // 读原始字符串再自己 parse：签名必须对"原始字节"算，解析后重序列化会变
      const raw = await new Promise((resolve, reject) => {
        let d = '';
        req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); });
        req.on('end', () => resolve(d));
        req.on('error', reject);
      });
      if (hooks.requireSignature()) {
        const v = hooks.verifySignature({
          secret: hooks.token(),
          timestamp: req.headers['x-nova-timestamp'],
          signature: req.headers['x-nova-signature'],
          rawBody: raw,
        });
        if (!v.ok) { json(res, 401, { error: '签名校验失败：' + v.error }); return; }
      }
      let b = {};
      try { b = raw ? JSON.parse(raw) : {}; } catch { json(res, 400, { error: 'body 不是合法 JSON' }); return; }
      const r = hooks.deliver({
        prompt: b && (b.prompt || b.text || b.message),
        convId: b && b.convId,
        title: b && b.title,
      });
      json(res, r.ok ? 200 : 400, r); return;
    }

    // REST /api/* 统一校验令牌。此前只有 WebSocket 校验，等于把重启、终端、
    // 文件读写、模型配置等接口裸放在本地甚至公网上。
    if (!isPublicPath(urlPath) && !urlPath.startsWith('/v1/') && !(urlPath === '/api/health' && isLoopbackReq(req))) {
      const tok = requestToken(req);
      // 主令牌（本机）或已配对设备的令牌（手机）都放行；
      // 设备令牌单独吊销，泄露一个不用换主令牌。
      const okMain = tok && tok === config.authToken;
      // 内核钥匙只够签发预览链接，别的一律不认（最小权限）。
      const okAgent = tok && config.agentKey && tok === config.agentKey && urlPath === '/api/files/link';
      const dev = (!okMain && !okAgent && pairing && tok) ? pairing.verify(tok) : null;
      if (!okMain && !okAgent && !dev) {
        json(res, 401, { error: '未授权：缺少或无效的令牌' });
        return;
      }
      if (dev) res.setHeader('x-nova-device', dev.id);
    }

    // 桌面助手轻量问答（纯聊天，不进 agent 循环）
    if (urlPath === '/api/assistant/chat' && method === 'POST') {
      const body = await readBody(req);
      await assistantChat(req, res, body || {});
      return;
    }

    // ===== 健康检查（观测层）=====
    // 为什么必须有：以前判断"后端死没死"只能靠"页面还能不能点"，
    // 用户说"崩了"我们连"进程还在、内核死了"和"进程没了"都分不清。
    // 这里把三件事实一次说清：外壳活着、内核还活着、有没有卡住的 run。
    if (urlPath === '/api/health' && method === 'GET') {
      const now = Date.now();
      const up = startedAt ? Math.round((now - startedAt) / 1000) : Math.round(process.uptime());
      let kernel = null;
      try { kernel = agents && agents.kernelStats ? agents.kernelStats() : null; } catch (e) { kernel = { error: String((e && e.message) || e) }; }
      let running = [];
      try { running = agents && agents.getRunning ? agents.getRunning() : []; } catch {}
      let mem = null;
      try {
        const m = process.memoryUsage();
        mem = { rssMB: Math.round(m.rss / 1048576), heapUsedMB: Math.round(m.heapUsed / 1048576) };
      } catch {}
      const crash = crashGuard && crashGuard.stats ? crashGuard.stats() : null;

      // checks：给前端/运维一个"哪一项坏了"的明确清单，而不是一个笼统的 ok:false
      const checks = [];
      checks.push({ name: 'shell', ok: true, detail: `pid ${process.pid} · 已运行 ${up}s` });
      if (kernel && typeof kernel.alive === 'number') {
        checks.push({
          name: 'kernel',
          ok: kernel.alive > 0 || kernel.clients === 0,
          detail: `进程 ${kernel.alive}/${kernel.clients} 存活${kernel.activeRuns ? ' · 活跃 run ' + kernel.activeRuns : ''}`,
        });
      } else {
        checks.push({ name: 'kernel', ok: null, detail: '内核未接入或未探测' });
      }
      // 卡住的 run：超过 3 分钟还在跑且没有活动，运维该介入了
      const stuck = running.filter((r) => Number(r.elapsed) > 180);
      checks.push({ name: 'runs', ok: stuck.length === 0, detail: running.length ? `运行中 ${running.length} 个${stuck.length ? '，其中 ' + stuck.length + ' 个超过 3 分钟' : ''}` : '空闲' });
      if (crash) {
        checks.push({
          name: 'crashes',
          ok: crash.crashesInWindow === 0,
          detail: crash.crashes ? `本进程 ${crash.crashes} 次${crash.crashesInWindow ? '（近 1 分钟 ' + crash.crashesInWindow + ' 次）' : ''}，最近：${crash.lastMessage || '-'}` : '无异常',
        });
      }
      const ok = checks.every((c) => c.ok !== false);
      json(res, ok ? 200 : 503, {
        ok, now, pid: process.pid, startedAt: startedAt || null, uptimeSec: up,
        port: config.listenPort, version: (() => { try { return require('../../../package.json').version; } catch { return null; } })(),
        memory: mem, kernel, running: running.map((r) => ({ convId: r.convId, model: r.model, elapsed: r.elapsed, type: r.type })),
        crashes: crash, checks,
        lastExit: crash ? crash.lastExit : null,
        logs: logger && logger.logDir ? logger.logDir : path.join(config.dataDir, 'logs'),
      });
      return;
    }

    // ===== 会议记录（#6 的可落地部分：转录文本落盘 + 纪要备料） =====
    if (urlPath === '/api/meetings' && method === 'GET' && meetings) {
      json(res, 200, { meetings: meetings.list(), stt: { configured: !!(process.env.NOVA_STT_PROVIDER && process.env.NOVA_STT_KEY), provider: process.env.NOVA_STT_PROVIDER || null } });
      return;
    }
    if (urlPath === '/api/meetings' && method === 'POST' && meetings) {
      const b = await readBody(req);
      try { json(res, 200, meetings.create({ title: b.title, convId: b.convId, startedAt: b.startedAt })); }
      catch (e) { json(res, 400, { error: e.message }); }
      return;
    }
    if (urlPath === '/api/meetings/segment' && method === 'POST' && meetings) {
      const b = await readBody(req);
      try { json(res, 200, meetings.addSegment(b.id, { speaker: b.speaker, text: b.text, at: b.at })); }
      catch (e) { json(res, 400, { error: e.message }); }
      return;
    }
    if (urlPath === '/api/meetings/transcript' && method === 'GET' && meetings) {
      const id = qp(req.url).id;
      const t = meetings.transcript(id);
      json(res, t ? 200 : 404, t || { error: '会议不存在' }); return;
    }
    if (urlPath === '/api/meetings/audio' && method === 'POST' && meetings) {
      const b = await readBody(req);
      try { json(res, 200, meetings.attachAudio(b.id, b.url)); }
      catch (e) { json(res, 400, { error: e.message }); }
      return;
    }
    // 实时/离线语音识别：没有凭据就明说，不假装能用
    if (urlPath === '/api/meetings/transcribe' && method === 'POST') {
      const provider = process.env.NOVA_STT_PROVIDER || '';
      const hasKey = !!(provider && process.env.NOVA_STT_KEY);
      if (!hasKey) {
        json(res, 501, {
          error: '未配置语音识别',
          need: ['NOVA_STT_PROVIDER（如 openai / deepgram / 阿里云）', 'NOVA_STT_KEY'],
          note: '配置后此处调用对应 provider；当前可先用 /api/meetings/segment 手动贴转录文本',
        });
        return;
      }
      json(res, 501, { error: 'provider 适配器未实现', provider, note: '凭据在，但该 provider 的调用适配还没写' });
      return;
    }

    // ===== 画布产物（artifact）：看板 / HTML 小工具 / 长文 =====
    if (urlPath === '/api/artifacts' && method === 'GET') {
      const convId = qp(req.url).convId || '';
      json(res, 200, artifacts ? artifacts.list(convId) : []); return;
    }
    if (urlPath === '/api/artifacts/get' && method === 'GET') {
      const q = qp(req.url);
      const convId = q.convId || '';
      const id = q.id || '';
      const a = artifacts ? artifacts.get(convId, id) : null;
      json(res, a ? 200 : 404, a || { error: '画布不存在' }); return;
    }
    if (urlPath === '/api/artifacts' && method === 'POST') {
      if (!artifacts) { json(res, 500, { error: '画布存储未就绪' }); return; }
      const b = await readBody(req);
      try {
        const a = artifacts.save({
          convId: b.convId, kind: b.kind, title: b.title, body: b.body, id: b.id,
        });
        json(res, 200, a); if (broadcast) broadcast({ type: 'artifact:saved', convId: a.convId, id: a.id });
      } catch (e) { json(res, 400, { error: e.message }); }
      return;
    }
    if (urlPath === '/api/artifacts/delete' && method === 'POST') {
      const b = await readBody(req);
      const r = artifacts ? artifacts.remove(b.convId, b.id) : { ok: false, error: '未就绪' };
      json(res, r.ok ? 200 : 404, r); return;
    }

    // ===== 手机配对 =====
    // 桌面（已鉴权）生成一次性代码；返回局域网可访问的地址
    if (urlPath === '/api/pair/new' && method === 'POST' && pairing) {
      const c = pairing.create();
      const host = req.headers.host || ('127.0.0.1:' + config.listenPort);
      const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
      const list = pairing.list();
      json(res, 200, {
        ...c,
        url: `${proto}://${host}/m.html?code=${c.code}`,
        expiresAtISO: new Date(c.expiresAt).toISOString(),
        // devices 返回完整列表（前端直接渲染）；数量单独给 deviceCount
        devices: list,
        deviceCount: list.filter(d => !d.revoked).length,
      });
      return;
    }
    // ===== 带签名的产物预览（公开端点，必须在鉴权之前）=====
    // 浏览器顶层打开链接带不了请求头，所以这里靠 URL 里的签名鉴权：
    // 签名绑定「绝对路径 + 过期时间」，只能读这一个文件，主令牌不出现在链接里。
    if (urlPath === '/api/files/preview' && method === 'GET') {
      const qf = qp(req.url);
      const abs = String(qf.p || '');
      const exp = Number(qf.exp || 0);
      const sig = String(qf.sig || '');
      if (!abs || !exp || !sig) { res.writeHead(400); res.end('bad link'); return; }
      if (exp < Date.now()) { res.writeHead(410); res.end('link expired'); return; }
      if (sig !== previewSig(abs, exp)) { res.writeHead(403); res.end('bad signature'); return; }
      const cand = resolveAllowedFile(abs);
      if (!cand) { res.writeHead(404); res.end('not found'); return; }
      const ext = path.extname(cand).toLowerCase();
      sendFileRange(req, res, cand, {
        mime: PREVIEW_MIME[ext] || 'application/octet-stream',
        headers: { 'X-Content-Type-Options': 'nosniff' },
      });
      return;
    }

    // ===== 邮箱验证码登录（公开端点，必须在鉴权之前）=====
    // 没令牌的人才需要登录，这三个端点若走统一鉴权就是死锁。
    // 前端拿 verify 返回的主令牌写 localStorage['nova.token']，之后 api.js 自动带上。
    if (urlPath === '/api/auth/config' && method === 'GET') {
      json(res, 200, emailAuth.publicConfig());
      return;
    }
    if (urlPath === '/api/auth/send-code' && method === 'POST') {
      const r = await emailAuth.sendCode();
      json(res, r.ok ? 200 : 429, r);
      return;
    }
    if (urlPath === '/api/auth/verify' && method === 'POST') {
      const b = await readBody(req);
      const r = emailAuth.verify(b && b.code);
      json(res, r.ok ? 200 : 400, r);
      return;
    }

    // 手机（无令牌）用代码换设备令牌；一次性
    if (urlPath === '/api/pair/claim' && method === 'POST' && pairing) {
      const b = await readBody(req);
      const ua = String(req.headers['user-agent'] || '');
      const ip = (req.socket && req.socket.remoteAddress) || '';
      const r = pairing.claim(b && b.code, { name: b && b.name, ua, ip });
      json(res, r.ok ? 200 : 400, r);
      return;
    }
    if (urlPath === '/api/pair/devices' && method === 'GET' && pairing) {
      json(res, 200, { devices: pairing.list(), codes: pairing.activeCodes() });
      return;
    }
    if (urlPath === '/api/pair/revoke' && method === 'POST' && pairing) {
      const b = await readBody(req);
      const r = pairing.revoke(b && (b.id || b.token));
      json(res, r.ok ? 200 : 400, r);
      return;
    }

    // 给前端/自己看：webhook 地址与令牌（要鉴权，别裸奔）
    if (urlPath === '/api/hooks' && method === 'GET') {
      const t = hooks.token();
      json(res, 200, { url: '/api/hooks/' + t, token: t }); return;
    }

    // ===== 插件早期分发（raw 反代类：先于核心 API 命中，如 novel 的 /api/files/*）=====
    if (plugins) {
      const early = await plugins.handleHttpEarly(req, res, { urlPath, method });
      if (early) return;
    }

    // ===== 对外 LLM 网关端点（协议转换）=====
    if (gw && (urlPath === '/v1/chat/completions' || urlPath === '/v1/messages') && method === 'POST') {
      const body = await readBody(req);
      if (gw.route(req, res, urlPath, body)) return;
    }

    // ===== 小说工作台 / dsh / 书架反代：已插件化，见 plugins/proxies（配置驱动，早期分发）=====

    // ===== 会话 API =====
    // ===== 命令注册表 / 真实用量 / 事件流 / 会话分支导出 =====
    if (urlPath === '/api/commands' && method === 'GET') {
      json(res, 200, { commands: commands ? commands.list() : [] }); return;
    }
    if (urlPath === '/api/commands/run' && method === 'POST') {
      if (!commands) { json(res, 500, { error: '命令注册表未就绪' }); return; }
      const b = await readBody(req);
      const r = await commands.run(b.id, { convId: b.convId || null });
      json(res, r.ok ? 200 : 400, r); return;
    }
    if (urlPath === '/api/insights' && method === 'GET') {
      json(res, 200, storeV2.getInsights(qp(req.url).convId || null)); return;
    }
    if (urlPath === '/api/events' && method === 'GET') {
      const q = qp(req.url);
      const opts = { limit: Number(q.limit) || 500 };
      if (q.type) opts.types = String(q.type).split(',');
      if (q.since) opts.since = Number(q.since);
      if (q.until) opts.until = Number(q.until);
      json(res, 200, { events: storeV2.getTimeline(q.convId || null, opts) }); return;
    }
    // 决策轨迹（#11）：按轮列出 / 读取
    if (urlPath === '/api/traces' && method === 'GET') {
      const q = qp(req.url);
      const traces = require('./trace-store');
      if (q.runId) {
        const t = traces.readTrace(config.dataDir, q.convId || null, q.runId);
        json(res, t ? 200 : 404, t || { error: '轨迹不存在' }); return;
      }
      json(res, 200, { traces: traces.listTraces(config.dataDir, q.convId || null) }); return;
    }
    if (urlPath === '/api/usage/summary' && method === 'GET') {
      json(res, 200, storeV2.eventBus.getUsageSummary()); return;
    }
    if (urlPath.startsWith('/api/conversations/') && urlPath.endsWith('/fork') && method === 'POST') {
      const id = urlPath.split('/')[3];
      const b = await readBody(req);
      const nc = storeV2.forkConversation(id, { atMsgId: b.atMsgId || null });
      json(res, nc ? 200 : 404, nc || { error: '会话不存在' }); return;
    }
    if (urlPath.startsWith('/api/conversations/') && urlPath.endsWith('/export') && method === 'GET') {
      const id = urlPath.split('/')[3];
      const out = storeV2.exportConversation(id, qp(req.url).format);
      if (!out) { json(res, 404, { error: '会话不存在' }); return; }
      // HTTP header 只允许 ASCII；中文标题用 RFC 5987 filename* 传递
      const asciiName = out.filename.replace(/[^\x20-\x7E]/g, '_');
      res.writeHead(200, {
        'Content-Type': out.format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + asciiName + '"; filename*=UTF-8\'\'' + encodeURIComponent(out.filename),
      });
      res.end(out.content); return;
    }
    if (urlPath === '/api/integrations' && method === 'GET') {
      json(res, 200, { integrations: integrations.list() }); return;
    }
    if (urlPath === '/api/integrations' && method === 'PUT') {
      const b = await readBody(req);
      json(res, 200, { ok: true, config: integrations.save(b) }); return;
    }
    if (urlPath === '/api/integrations/check' && method === 'GET') {
      json(res, 200, { integrations: await integrations.check() }); return;
    }
    if (urlPath === '/api/mcp/scaffold' && method === 'POST') {
      try { json(res, 200, mcpScaffold.scaffold(await readBody(req))); }
      catch (e) { json(res, 400, { error: e.message || String(e) }); }
      return;
    }
    if (urlPath === '/api/mcp/probe' && method === 'POST') {
      json(res, 200, await mcp.probeAll()); return;
    }
    // MCP 工具试跑：配完立刻验证能不能真调通（agent 侧走内核常驻连接）
    if (urlPath === '/api/mcp/call' && method === 'POST') {
      try {
        const b = await readBody(req);
        if (!b || !b.server || !b.tool) {
          json(res, 400, { ok: false, error: '需要 server 与 tool 参数' }); return;
        }
        json(res, 200, await mcp.callTool(String(b.server), String(b.tool), b.args || {}));
      } catch (e) {
        json(res, 500, { ok: false, error: e.message || String(e) });
      }
      return;
    }
    if (urlPath.startsWith('/api/mcp/') && urlPath.endsWith('/enabled') && method === 'PUT') {
      const name = decodeURIComponent(urlPath.split('/')[3]);
      const b = await readBody(req);
      json(res, 200, mcp.setEnabled(name, !!b.enabled)); return;
    }
    if (urlPath === '/api/approval-grants' && method === 'GET') {
      json(res, 200, agents && agents.approvalGrants ? agents.approvalGrants.list() : { always: [], sessions: {} }); return;
    }
    if (urlPath === '/api/approval-grants' && method === 'DELETE') {
      if (agents && agents.approvalGrants) agents.approvalGrants.clear();
      json(res, 200, { ok: true }); return;
    }
    if (urlPath === '/api/plugins/reload' && method === 'POST') {
      json(res, 200, plugins.reloadAll()); return;
    }

    if (urlPath === '/api/conversations' && method === 'GET') { json(res, 200, store.listConversations()); return; }
    if (urlPath === '/api/conversations' && method === 'POST') {
      const b = await readBody(req);
      const c = store.createConversation(b.title, { groupAgents: b.groupAgents, groupRounds: b.groupRounds, model: b.model });
      json(res, 200, c);
      return;
    }
    if (urlPath.startsWith('/api/conversations/')) {
      const id = urlPath.split('/')[3];
      if (method === 'GET') {
        const c = store.getConversation(id);
        if (!c) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, c);
        return;
      }
      if (method === 'DELETE' && urlPath.includes('/messages/')) {
        const mid = urlPath.split('/')[5];
        const ok = store.deleteMessage(id, mid);
        json(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not found' });
        return;
      }
      if (method === 'PUT' && urlPath.endsWith('/model')) {
        // 会话内切换模型：绑定到会话元数据，下次打开该会话自动恢复
        const body = await readBody(req) || {};
        const model = String(body.model || '');
        const ok = store.setConversationMeta(id, { model });
        json(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not found' });
        return;
      }
      if (method === 'DELETE') { store.deleteConversation(id); json(res, 200, { ok: true }); return; }
    }

    // ===== 通知 API =====
    if (urlPath === '/api/notifications' && method === 'GET') { json(res, 200, store.listNotifications()); return; }
    // G5-M2：外部监控/看门狗的推送入口（令牌鉴权与其它 /api/* 一致）。
    // 服务器上的 cron 监控脚本靠它把磁盘/内存/端口异常推进通知中心。
    if (urlPath === '/api/notifications' && method === 'POST') {
      const body = await readBody(req) || {};
      const notif = store.addNotification(String(body.type || 'monitor'), String(body.title || '通知'), String(body.body || ''), body.convId || null);
      try { broadcast({ type: 'notify', notif }); } catch {}
      json(res, 200, { ok: true, notif });
      return;
    }
    if (urlPath === '/api/notifications/read' && method === 'POST') { store.markNotificationsRead(); json(res, 200, { ok: true }); return; }

    // ===== 人设与用户画像（SOUL.md / USER.md）=====
    // 这两个文件此前只能手动去 ~/.nova/ 找——等于「有这功能但没人知道」。
    // 读返回完整内容（界面要编辑）；写做体积限制 + .bak 备份 + 原子写。
    if (urlPath === '/api/identity' && method === 'GET') {
      json(res, 200, readIdentityRaw({ workspace: currentProjectRoot(), home: os.homedir() }));
      return;
    }
    if (urlPath === '/api/identity' && method === 'PUT') {
      const b = await readBody(req);
      const r = saveIdentity({
        workspace: currentProjectRoot(),
        home: os.homedir(),
        scope: b.scope === 'global' ? 'global' : 'workspace',
        soul: b.soul,
        user: b.user,
      });
      json(res, r.ok ? 200 : 400, r);
      return;
    }

    // ===== 首次启动引导（不拦路：状态 + 测连接 + 一键完成 + 跳过）=====
    if (urlPath === '/api/onboarding' && method === 'GET') {
      json(res, 200, onboarding.status());
      return;
    }
    if (urlPath === '/api/onboarding/test' && method === 'POST') {
      const b = await readBody(req);
      json(res, 200, await onboarding.test(b || {}));
      return;
    }
    if (urlPath === '/api/onboarding/complete' && method === 'POST') {
      const b = await readBody(req);
      const r = onboarding.complete(b || {});
      json(res, r.ok ? 200 : 400, r);
      return;
    }
    if (urlPath === '/api/onboarding/skip' && method === 'POST') {
      json(res, 200, onboarding.skip());
      return;
    }

    // ===== 快照（与内核 checkpoint.py 同一套磁盘格式）=====
    // 之前只有 agent 能用工具列表/还原，界面上看不到——又一个「后端有、前端没入口」。
    // GET 只读；POST 预览不写盘，只有 dry_run=false 才真的动文件。
    if (urlPath === '/api/checkpoints' && method === 'GET') {
      const root = currentProjectRoot();
      json(res, 200, { checkpoints: ckpt.list(root, 20), root });
      return;
    }
    if (urlPath === '/api/checkpoints/preview' && method === 'POST') {
      const b = await readBody(req);
      try {
        json(res, 200, ckpt.preview(currentProjectRoot(), b.id || 'latest',
          { removeCreated: !!b.removeCreated }));
      } catch (e) {
        json(res, 404, { error: e.message });
      }
      return;
    }
    if (urlPath === '/api/checkpoints/restore' && method === 'POST') {
      const b = await readBody(req);
      if (b.dryRun !== false) { json(res, 400, { error: '还原是破坏性操作：请先预览，再显式传 dryRun=false' }); return; }
      try {
        const r = ckpt.restore(currentProjectRoot(), b.id || 'latest',
          { removeCreated: !!b.removeCreated });
        json(res, r.ok ? 200 : 500, r);
      } catch (e) {
        json(res, 404, { error: e.message });
      }
      return;
    }

    // ===== 记忆库 API =====
    if (urlPath === '/api/memory' && method === 'GET') {
      // 记忆页要反映"我真的记得什么"：除了手动添加的 memory.json 条目，
      // 还要把长期事实（USER.md 追加的事实 / SOUL 摘要）列进来，
      // 否则 remember 工具记了一堆东西，页面却永远是空的（2026-11-19 现场）。
      const manual = store.listMemory();
      const facts = [];
      try {
        const fs = require('fs');
        const path = require('path');
        const os = require('os');
        const { candidateFiles } = require('./identity-bridge');
        // 和注入用的是同一套路径解析：项目内 workspace/.nova 优先，其次 ~/.nova
        const workspace = config.workspaceDir || path.join(config.dataDir, '..', 'workspace');
        const cands = candidateFiles(workspace, os.homedir()).filter(f => f.endsWith('USER.md'));
        for (const f of cands) {
          if (!fs.existsSync(f)) continue;
          const txt = fs.readFileSync(f, 'utf8');
          const lines = txt.split('\n').map(l => l.trim()).filter(l => l.startsWith('- '));
          lines.forEach((l, i) => facts.push({
            id: 'user-md:' + i,
            text: l.replace(/^- /, ''),
            at: (() => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } })(),
            source: 'USER.md',
            readonly: true,
            file: f,
          }));
          break;    // 项目内的优先，命中就不再看全局
        }
      } catch {}
      json(res, 200, [...facts, ...manual]); return;
    }
    if (urlPath === '/api/memory' && method === 'POST') {
      const b = await readBody(req);
      const text = String(b.text || '').trim();
      if (!text) { json(res, 400, { error: '内容不能为空' }); return; }
      const rec = store.addMemory(text);
      json(res, 200, rec);
      return;
    }
    if (urlPath.startsWith('/api/memory/')) {
      const id = urlPath.split('/')[3];
      if (method === 'DELETE') { store.deleteMemory(id); json(res, 200, { ok: true }); return; }
    }

    // ===== 全局检索 API（跨会话消息搜索）=====
    if (urlPath === '/api/search' && method === 'GET') {
      const q = qp(req.url).q || '';
      json(res, 200, store.searchConversations(q));
      return;
    }

    // ===== 插件管理 API（列表 + 启停）=====
    if (urlPath === '/api/plugins' && method === 'GET') { json(res, 200, plugins ? plugins.list() : []); return; }
    // 插件状态：加载了哪些、从哪个目录、失败明细（坏插件只在这里留一条，不影响启动）
    if (urlPath === '/api/plugins/status' && method === 'GET') {
      json(res, 200, plugins ? plugins.status() : { loaded: [], failures: [] }); return;
    }
    // 生成插件骨架到 ~/.nova/plugins/<name>，生成后 POST /api/plugins/reload 即热载
    if (urlPath === '/api/plugins/scaffold' && method === 'POST') {
      if (!plugins) { json(res, 500, { error: '插件系统未就绪' }); return; }
      const b = await readBody(req);
      try {
        const r = plugins.scaffold(b && b.name, { overwrite: !!(b && b.overwrite) });
        json(res, 200, { ok: true, ...r, note: 'POST /api/plugins/reload 后生效' });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
      return;
    }
    if (urlPath.startsWith('/api/plugins/') && method === 'POST') {
      const name = urlPath.split('/')[3];
      const b = await readBody(req);
      if (!plugins) { json(res, 500, { error: '插件系统未就绪' }); return; }
      const known = plugins.list().some(p => p.name === name);
      if (!known) { json(res, 404, { error: '插件不存在' }); return; }
      plugins.setEnabled(name, !!b.enabled);
      json(res, 200, { ok: true, name, enabled: !!b.enabled, note: '重启服务后生效' });
      return;
    }

    // ===== 后台任务 / 定时任务 / 长跑模式：已插件化，见 plugins/tasks、plugins/cron、plugins/longrun =====
    // 插件路由在本函数尾部（dsh 兜底转发之前）统一分发。

    // ===== 任务模板 / 配方库 API =====
    if (urlPath === '/api/templates' && method === 'GET') { json(res, 200, store.listTemplates()); return; }
    if (urlPath === '/api/templates' && method === 'POST') {
      const b = await readBody(req);
      if (!String(b.prompt || '').trim()) { json(res, 400, { error: '模板内容不能为空' }); return; }
      const t = store.createTemplate(b);
      json(res, 200, t);
      return;
    }
    if (urlPath === '/api/templates/run' && method === 'POST') {
      const b = await readBody(req);
      const rendered = store.renderTemplate(b.id, b.values);
      if (!rendered) { json(res, 404, { error: '模板不存在' }); return; }
      const prompt = String(rendered.prompt || '').trim();
      if (!prompt) { json(res, 400, { error: '渲染后内容为空，请检查参数' }); return; }
      const mc = (b.model && models.findModel(b.model)) || models.findModel(rendered.template.model) || models.findModel('huoshan') || models.findModel('codex');
      if (!mc) { json(res, 400, { error: '模型不存在' }); return; }
      const convId = (b.convId && store.getConversation(b.convId)) ? b.convId : store.createConversation().id;
      store.appendMessage(convId, { role: 'user', content: prompt, at: Date.now(), model: mc.id, mode: 'task' });
      const tasksPlugin = plugins && plugins.get ? plugins.get('tasks') : null;
      if (!tasksPlugin) { json(res, 500, { error: 'tasks 插件未启用，无法运行模板' }); return; }
      const task = tasksPlugin.enqueue({ model: mc.id, prompt, convId });
      json(res, 200, { task, template: rendered.template, prompt });
      return;
    }
    if (urlPath.startsWith('/api/templates/')) {
      const id = urlPath.split('/')[3];
      if (method === 'PUT') {
        const b = await readBody(req);
        const t = store.updateTemplate(id, b);
        if (!t) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, t);
        return;
      }
      if (method === 'DELETE') { store.deleteTemplate(id); json(res, 200, { ok: true }); return; }
    }

    // ===== 项目（工作区）管理器 =====
    if (urlPath === '/api/projects' && method === 'GET') {
      const { current, projects } = store.listProjects();
      const root = config.defaultProject;
      json(res, 200, { current, root, projects: projects.map(p => {
        const dir = path.join(root, p.dir || p.id);
        let hasGit = false, fileCount = 0;
        try { hasGit = fs.existsSync(path.join(dir, '.git')); fileCount = fs.readdirSync(dir).length; } catch {}
        return { ...p, hasGit, dir, fileCount };
      }) });
      return;
    }
    if (urlPath === '/api/projects' && method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      if (!name) { json(res, 400, { error: '项目名不能为空' }); return; }
      if (!/^[\w\u4e00-\u9fa5-]+$/.test(name)) { json(res, 400, { error: '项目名只能含中文/字母/数字/下划线/连字符' }); return; }
      // 目录名：保留中文/字母/数字，只过滤路径危险字符（/ \ .. 等）与空白
      let safeDir = b.dir || name;
      safeDir = safeDir.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/\.\./g, '').replace(/^_+|_+$/g, '');
      if (!safeDir) safeDir = 'p' + Date.now();
      const p = store.createProject({ name, desc: b.desc, dir: safeDir });
      // 建目录 + git 仓库
      try {
        const dir = path.join(config.defaultProject, safeDir);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        if (!fs.existsSync(path.join(dir, '.git'))) {
          const { execSync } = require('child_process');
          execSync('git init -q', { cwd: dir });
          execSync('git config user.email nova@localhost', { cwd: dir });
          execSync('git config user.name nova', { cwd: dir });
          fs.writeFileSync(path.join(dir, 'README.md'), '# ' + name + '\n');
          execSync('git add .', { cwd: dir });
          execSync('git commit -qm init', { cwd: dir });
        }
      } catch (e) { console.log('[nova] 创建项目目录失败:', e.message); }
      json(res, 200, p);
      return;
    }
    if (urlPath.startsWith('/api/projects/')) {
      const seg = urlPath.split('/')[3];
      if (seg === 'current' && method === 'POST') {
        const b = await readBody(req);
        const ok = store.setCurrentProject(b.id);
        if (!ok) { json(res, 404, { error: '项目不存在' }); return; }
        json(res, 200, { ok: true, current: b.id });
        return;
      }
      // 有具体 id 的增删改
      const id = seg;
      if (method === 'PUT') {
        const b = await readBody(req);
        const p = store.updateProject(id, { name: b.name, desc: b.desc });
        if (!p) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, p);
        return;
      }
      if (method === 'DELETE') {
        const ok = store.deleteProject(id);
        if (!ok) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, { ok: true });
        return;
      }
    }

    // ===== 模型列表（新建会话选择器）=====
    // available/availWhy：本机执行器可用性（没装 codex/hermes 时前端标"未安装"，
    // 避免用户选了才在聊天里收获一屏启动失败）。探测是纯 fs 的，10s 缓存，不会拖慢接口。
    if (urlPath === '/api/models') {
      let list = models.listPublic();
      try {
        const av = (agents && agents.availability) ? agents.availability() : {};
        list = list.map(m => {
          const a = av[m.id];
          return a ? { ...m, available: a.available !== false, availWhy: a.reason || '' } : m;
        });
      } catch {}
      json(res, 200, list); return;
    }
    if (urlPath === '/api/nodes') { json(res, 200, nodes.listNodes()); return; }

    // ===== 执行器可用性（诊断用：哪个 agent 真的能跑）=====
    // 路由会按这份结果过滤，前端也可以据此把不可用的执行器置灰
    if (urlPath === '/api/executors') {
      if (!availability) { json(res, 200, []); return; }
      // listConfig 才带 type；这里只回白名单字段，不会把打码后的密钥吐出去
      const list = models.listConfig().filter(m => m.canAgent);
      const out = await Promise.all(list.map(async m => {
        // 远程节点要按具体 nodeId 判断在线，不能用 type 级全局探测——
        // 否则 A 节点在线却把指向 B（离线）的节点模型也标成可用（或反过来）。
        if (m.type === 'node') {
          const nid = m.nodeId || m.model;
          const ok = !!(nid && nodes && typeof nodes.isOnline === 'function' && nodes.isOnline(nid));
          return { id: m.id, name: m.name, type: m.type, ok, detail: ok ? '节点在线' : `节点离线（${nid || '未指定'}）` };
        }
        const probeId = ['codex', 'hermes', 'nova-kernel', 'dsh'].includes(m.type) ? m.type : m.id;
        const p = await availability.probe(probeId).catch(e => ({ ok: false, reason: e.message }));
        return { id: m.id, name: m.name, type: m.type, ok: !!p.ok, detail: p.version || p.reason || '' };
      }));
      json(res, 200, out);
      return;
    }

    // ===== 模型配置（设置页读写）=====
    if (urlPath === '/api/models/config' && method === 'GET') { json(res, 200, models.listConfig()); return; }
      // 网关用量统计（渠道/模型聚合 + 今日 + 最近50条明细）
      if (urlPath === '/api/gateway/usage' && method === 'GET') {
        const usageFile = path.join(config.dataDir, 'gateway-usage.jsonl');
        const rows = [];
        try {
          for (const line of fs.readFileSync(usageFile, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try { rows.push(JSON.parse(line)); } catch {}
          }
        } catch {}
        const total = { calls: rows.length, inTokens: 0, outTokens: 0, cachedTokens: 0, cost: 0, fallbacks: 0 };
        const byModel = {}, byBase = {};
        rows.forEach(r => {
          total.inTokens += +r.inTokens || 0; total.outTokens += +r.outTokens || 0;
          total.cachedTokens += +r.cachedTokens || 0;
          total.cost += +(r.cost || 0); if (r.fallback) total.fallbacks++;
          byModel[r.model] = (byModel[r.model] || 0) + 1;
          byBase[r.baseUrl] = (byBase[r.baseUrl] || 0) + 1;
        });
        const todayKey = new Date().toDateString();
        const todayRows = rows.filter(r => new Date(+r.ts).toDateString() === todayKey);
        json(res, 200, {
          total: { ...total, cost: +total.cost.toFixed(5) },
          today: { calls: todayRows.length, inTokens: todayRows.reduce((a, r) => a + (+r.inTokens || 0), 0), outTokens: todayRows.reduce((a, r) => a + (+r.outTokens || 0), 0), cost: +todayRows.reduce((a, r) => a + (+r.cost || 0), 0).toFixed(5) },
          byModel, byBase, recent: rows.slice(-50),
        });
        return;
      }
    // ===== 网关维护：渠道配置读取（channel apiKey 打码） =====
    if (urlPath === '/api/gateway/config' && method === 'GET') {
      const modelsCfg = models.listConfig(); // 顶层 apiKey 已打码
      const out = (modelsCfg || []).filter(m => m.canChat || (m.channels && m.channels.length)).map(m => {
        // 模型级共享接口/模型名
        const mb = m.baseUrl || (Array.isArray(m.channels) && m.channels[0] && m.channels[0].baseUrl) || '';
        const mm = m.model || (Array.isArray(m.channels) && m.channels[0] && m.channels[0].model) || '';
        const chans = Array.isArray(m.channels) && m.channels.length
          ? m.channels.map((c, i) => {
              const overBase = c.baseUrl && c.baseUrl !== mb ? c.baseUrl : '';
              const overModel = c.model && c.model !== mm ? c.model : '';
              return { index: i, baseUrl: overBase, model: overModel, costPerM: c.costPerM || 0, costPerMOut: c.costPerMOut || 0, apiKeyMask: !!(c.apiKey && String(c.apiKey).startsWith('••••')), apiKeyTail: c.apiKey ? String(c.apiKey).slice(-6) : '' };
            })
          : [{ index: 0, baseUrl: '', model: '', costPerM: m.costPerM || 0, costPerMOut: m.costPerMOut || 0, apiKeyMask: !!(m.apiKey && String(m.apiKey).startsWith('••••')), apiKeyTail: m.apiKey ? String(m.apiKey).slice(-6) : '' }];
        return { id: m.id, name: m.name, type: m.type, canChat: m.canChat, baseUrl: mb, model: mm, channels: chans };
      });
      json(res, 200, { enabled: !!config.gatewayEnabled, gatewayBase: `${req.headers.host || config.listenHost}`, tokenSet: !!(config.gatewayToken), models: out });
      return;
    }
    // ===== 网关维护：保存渠道配置（全量覆盖对话模型，掩码 key 保留原值；agent 模型不受影响） =====
    // 数据模型：模型级共享 baseUrl/model；每个渠道只需 apiKey，baseUrl/model 可留空继承模型级
    if (urlPath === '/api/gateway/config' && method === 'PUT') {
      const body = await readBody(req);
      const incoming = Array.isArray(body.models) ? body.models : [];
      // 原始模型池（findModel 真实 key）
      const raw = models.listConfig().map(m => models.findModel(m.id)).filter(Boolean);
      // 保留非对话模型（agent / 系统）不动
      const kept = raw.filter(m => !(m.canChat || (Array.isArray(m.channels) && m.channels.length)));
      const out = [];
      for (const iv of incoming) {
        const old = raw.find(x => x.id === iv.id);
        const oldChansArr = (old && Array.isArray(old.channels) && old.channels.length)
          ? old.channels
          : (old ? [{ baseUrl: old.baseUrl, apiKey: old.apiKey, model: old.model, costPerM: old.costPerM || 0, costPerMOut: old.costPerMOut || 0 }] : []);
        // 模型级共享接口与模型名（渠道未覆盖时继承）
        const mBaseUrl = iv.baseUrl || (iv.channels && iv.channels[0] && iv.channels[0].baseUrl) || old?.baseUrl || '';
        const mModel = iv.model || (iv.channels && iv.channels[0] && iv.channels[0].model) || old?.model || '';
        const newChans = (iv.channels || []).map(nc => {
          const oldChan = oldChansArr.find(oc =>
            (oc.apiKey && String(oc.apiKey).slice(-6) === nc.apiKeyTail && nc.apiKeyTail) ||
            (oc.baseUrl === nc.baseUrl && !nc.apiKeyTail));
          return {
            baseUrl: nc.baseUrl || mBaseUrl, // 渠道可覆盖，否则继承模型级
            apiKey: (nc.apiKey && !String(nc.apiKey).startsWith('••••') ? nc.apiKey : (oldChan?.apiKey || '')),
            model: nc.model || mModel || old?.model || '',
            costPerM: +nc.costPerM || 0,
            costPerMOut: +nc.costPerMOut || 0,
          };
        }).filter(c => c.apiKey || (c.baseUrl && c.baseUrl !== mBaseUrl) || c.model); // 至少填了 key 或自定义接口
        const m = { ...(old || {}), id: iv.id, name: iv.name || iv.id, type: iv.type || 'openai', canChat: true, canAgent: false, baseUrl: mBaseUrl, model: mModel, channels: newChans };
        if (newChans.length === 1) {
          m.baseUrl = newChans[0].baseUrl; m.apiKey = newChans[0].apiKey; m.model = newChans[0].model; m.costPerM = newChans[0].costPerM; m.costPerMOut = newChans[0].costPerMOut;
          delete m.channels;
        }
        out.push(m);
      }
      models.saveModels([...kept, ...out]);
      models.loadModels();
      json(res, 200, { ok: true });
      return;
    }
    // ===== 网关维护：连通性测试（可测已保存渠道 index，或临时渠道 chan 未保存值） =====
    if (urlPath === '/api/gateway/test' && method === 'POST') {
      const body = await readBody(req);
      const m = models.findModel(body.model);
      if (!m) { json(res, 404, { error: '模型不存在' }); return; }
      const chans = Array.isArray(m.channels) && m.channels.length ? m.channels : [{ baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, costPerM: m.costPerM || 0, costPerMOut: m.costPerMOut || 0 }];
      let target, idx = body.channel != null ? +body.channel : 0;
      if (body.chan && (body.chan.baseUrl || body.chan.apiKey)) {
        // 测临时渠道（编辑弹窗未保存值）
        const base = chans.find(c => (c.apiKey && String(c.apiKey).slice(-6) === body.chan.apiKeyTail)) || chans[0] || {};
        target = { baseUrl: body.chan.baseUrl || base.baseUrl || '', apiKey: body.chan.apiKey || base.apiKey || '', model: body.chan.model || base.model || m.model };
      } else {
        if (!chans[idx]) { json(res, 400, { error: '渠道不存在' }); return; }
        target = chans[idx];
      }
      if (!llm) { json(res, 503, { error: '网关未启用' }); return; }
      try {
        const t0 = Date.now();
        let out = ''; let u = null;
        await llm.streamOpenAIChat({ ...m, channels: [target] }, [{ role: 'user', content: 'ping' }], d => { out += d; }, x => { u = x; });
        json(res, 200, { ok: true, latency: Date.now() - t0, model: target.model || m.model, hint: String(out).slice(0, 40), channel: idx });
      } catch (e) {
        json(res, 200, { ok: false, error: e.message, channel: idx, latency: 0 });
      }
      return;
    }
    if (urlPath === '/api/models/config' && method === 'PUT') {
      const body = await readBody(req);
      const list = body.models || [];
      // 只更新可编辑字段，保留 id
      const merged = list.map(incoming => {
        const old = models.findModel(incoming.id) || {};
        let clean = { ...incoming };
        // 掩码 key(••••)表示未改动,保留旧 key
        if (clean.apiKey && String(clean.apiKey).includes('••••')) { delete clean.apiKey; }
        return { ...old, ...clean, id: old.id || incoming.id };
      });
      models.saveModels(merged);
      models.loadModels();
      json(res, 200, { ok: true });
      return;
    }

    // ===== 工作区文件 API =====
    if (urlPath === '/api/files' && method === 'GET') {
      const p = qp(req.url).path || '';
      const abs = projectResolve(p);
      if (!abs) { json(res, 403, { error: '路径越界' }); return; }
      let st;
      try { st = fs.statSync(abs); } catch { json(res, 404, { error: '路径不存在' }); return; }
      if (!st.isDirectory()) {
        json(res, 200, { file: true, name: path.basename(abs), size: st.size, path: p });
        return;
      }
      let entries = [];
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true }).map(de => {
          const rel = p ? p + '/' + de.name : de.name;
          let size = 0, mtime = 0;
          try { const s = fs.statSync(path.join(abs, de.name)); size = s.size; mtime = s.mtimeMs; } catch {}
          return { name: de.name, dir: de.isDirectory(), path: rel, size, mtime };
        });
      } catch (e) { json(res, 500, { error: e.message }); return; }
      entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
      json(res, 200, { cwd: p, entries });
      return;
    }
    if (urlPath === '/api/files/read' && method === 'GET') {
      const p = qp(req.url).path || '';
      const abs = projectResolve(p);
      if (!abs) { json(res, 403, { error: '路径越界' }); return; }
      let st;
      try { st = fs.statSync(abs); } catch { json(res, 404, { error: '路径不存在' }); return; }
      if (st.isDirectory()) { json(res, 400, { error: '是目录' }); return; }
      if (st.size > 512 * 1024) { json(res, 413, { error: '文件过大（>512KB）' }); return; }
      try { json(res, 200, { name: path.basename(abs), path: p, size: st.size, content: fs.readFileSync(abs, 'utf8') }); }
      catch (e) { json(res, 500, { error: '读取失败: ' + e.message }); }
      return;
    }

    // ===== 浏览器面板：内核 BrowserTool 画面直播（前端 1.5s 轮询这两个端点）=====
    // 注意：内核写画面的 workspace 由 agent-service 的 pickCheckDir() 决定——
    // 开了 NOVA_ALLOW_OUTSIDE_WORKSPACE 时是 config.rootDir（即仓库根），
    // 否则是项目根；而 currentProjectRoot() 无项目时回落 defaultProject（仓库下的 workspace 目录），
    // 两者差一层 workspace/，曾导致面板永远读到旧图、显示"空闲"。这里用同一套逻辑算。
    const { pickCheckDir } = require('./completion-gate');
    const panelRoot = pickCheckDir({
      allowOutside: process.env.NOVA_ALLOW_OUTSIDE_WORKSPACE === '1',
      workspaceDir: currentProjectRoot(),
      rootDir: config.rootDir,
    });
    if (urlPath === '/api/browser/panel.json' && method === 'GET') {
      const dir = resolveInside(panelRoot, '.nova/browser');
      let state = null;
      let mtime = 0;
      if (dir) {
        try { state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { /* 还没开过浏览器 */ }
        try { mtime = fs.statSync(path.join(dir, 'panel.jpg')).mtimeMs; } catch { /* 还没画面 */ }
      }
      json(res, 200, { ok: true, active: !!(state && state.active), url: (state && state.url) || '', title: (state && state.title) || '', action: (state && state.action) || '', mtime });
      return;
    }
    if (urlPath === '/api/browser/panel.jpg' && method === 'GET') {
      const img = resolveInside(panelRoot, '.nova/browser/panel.jpg');
      if (!img) { json(res, 403, { error: '路径越界' }); return; }
      let buf;
      try { buf = fs.readFileSync(img); } catch { json(res, 404, { error: '暂无画面' }); return; }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
      res.end(buf);
      return;
    }
    // 人工接管浏览器：前端把坐标/文字发来，直接调内核 browser 工具（manual=true 绕过 AI 门闩）
    if (urlPath === '/api/browser/act' && method === 'POST') {
      if (!agents || typeof agents.browserAct !== 'function') { json(res, 503, { error: '内核未就绪' }); return; }
      let b;
      try { b = await readBody(req); } catch (e) { json(res, 400, { error: '请求体解析失败: ' + e.message }); return; }
      try {
        const r = await agents.browserAct(b || {});
        json(res, 200, { ok: true, result: r });
      } catch (e) {
        json(res, 502, { error: (e && e.message) || String(e) });
      }
      return;
    }

    if (urlPath === '/api/files/write' && method === 'PUT') {
      const b = await readBody(req);
      const abs = projectResolve(b.path || '');
      if (!abs) { json(res, 403, { error: '路径越界' }); return; }
      const content = String(b.content || '');
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
        store.emitEvent('file.write', b.convId || null, { path: b.path, bytes: content.length });
        json(res, 200, { ok: true, path: b.path, size: content.length });
      } catch (e) { json(res, 500, { error: '写入失败: ' + e.message }); }
      return;
    }

    // ===== 改动可信呈现：agent 改了什么 → 列表 / 逐文件 diff / 采纳（提交）/ 回滚 =====
    // 全部走 execFileSync（不经过 shell，无注入面）+ projectResolve（防越界）。
    function gitInProj(args) {
      return execFileSync('git', args, { cwd: currentProjectRoot(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    }
    const INTERNAL_FILE_RE = /^["']?\.{1,2}\/?\.nova\//;

    if (urlPath === '/api/changes' && method === 'GET') {
      try {
        // -uall：未跟踪目录展开为具体文件列表（否则卡片里会出现 notes/ 这种目录条目，diff 直接 500）
        const por = gitInProj(['status', '--porcelain', '-uall']).trim();
        const files = por.split('\n').filter(Boolean)
          .map(line => ({ status: line.slice(0, 2).trim() || 'M', path: line.slice(3).trim().replace(/^"|"$/g, '') }))
          .filter(f => !INTERNAL_FILE_RE.test(f.path));
        json(res, 200, { files });
      } catch (e) { json(res, 200, { files: [], error: e.message }); }
      return;
    }

    if (urlPath === '/api/changes/diff' && method === 'GET') {
      const rel = qp(req.url).path || '';
      const abs = projectResolve(rel);
      if (!abs || !rel) { json(res, 403, { error: '路径越界' }); return; }
      try {
        // 目录：逐个列出目录内变更文件做合并预览（git diff 不能直接对目录用）
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
          const inner = gitInProj(['status', '--porcelain', '-uall', '--', rel]).trim().split('\n').filter(Boolean)
            .map(line => line.slice(3).trim().replace(/^"|"$/g, ''));
          let merged = '目录（含 ' + inner.length + ' 个变更文件）：\n';
          for (const f of inner.slice(0, 20)) {
            merged += '\n───── ' + f + ' ─────\n';
            try {
              merged += fs.readFileSync(path.join(currentProjectRoot(), f), 'utf8').split('\n').slice(0, 80).join('\n') + '\n';
            } catch { merged += '（无法读取）\n'; }
          }
          json(res, 200, { path: rel, diff: merged.slice(0, 100000) });
          return;
        }
        const st = gitInProj(['status', '--porcelain', '--', rel]).trim();
        let diff;
        if (st.startsWith('??')) {
          // 未跟踪文件没有 HEAD 版本可 diff：给内容预览
          const content = fs.readFileSync(abs, 'utf8');
          diff = '新文件（未跟踪）内容预览：\n\n' + content.split('\n').slice(0, 300).join('\n');
        } else {
          diff = gitInProj(['diff', 'HEAD', '--', rel]);
        }
        json(res, 200, { path: rel, diff: String(diff).slice(0, 100000) });
      } catch (e) { json(res, 500, { error: e.message }); }
      return;
    }

    if (urlPath === '/api/changes/accept' && method === 'POST') {
      try {
        const b = await readBody(req);
        let rels = null;
        if (Array.isArray(b.paths) && b.paths.length) {
          rels = b.paths.map(p => {
            if (!projectResolve(String(p))) throw new Error('路径越界: ' + p);
            return String(p);
          });
          gitInProj(['add', '--', ...rels]);
        } else {
          gitInProj(['add', '-A']);
        }
        try { gitInProj(['reset', '-q', '--', '.nova']); } catch {} // 内核状态文件不该进提交
        gitInProj(['-c', 'user.name=nova', '-c', 'user.email=nova@localhost', 'commit', '-qm', String(b.message || 'Nova: 采纳 agent 改动').slice(0, 200)]);
        const rev = gitInProj(['rev-parse', '--short', 'HEAD']).trim();
        store.emitEvent('changes.accept', null, { files: rels ? rels.length : 'all', rev });
        json(res, 200, { ok: true, rev });
      } catch (e) { json(res, 500, { error: e.message }); }
      return;
    }

    if (urlPath === '/api/changes/discard' && method === 'POST') {
      try {
        const b = await readBody(req);
        const rel = String(b.path || '');
        const abs = projectResolve(rel);
        if (!abs || !rel) { json(res, 403, { error: '路径越界' }); return; }
        if (!fs.existsSync(abs)) { json(res, 404, { error: '文件不存在' }); return; }
        const st = gitInProj(['status', '--porcelain', '--', rel]).trim();
        if (st.startsWith('??')) {
          // 未跟踪文件的"回滚"= 删除。不直接删：先移进 .nova/discard/ 留底，可人工找回。
          const trashDir = path.join(currentProjectRoot(), '.nova', 'discard');
          fs.mkdirSync(trashDir, { recursive: true });
          fs.renameSync(abs, path.join(trashDir, Date.now() + '-' + path.basename(abs)));
        } else {
          gitInProj(['checkout', 'HEAD', '--', rel]);
        }
        store.emitEvent('changes.discard', null, { path: rel, untracked: st.startsWith('??') });
        json(res, 200, { ok: true });
      } catch (e) { json(res, 500, { error: e.message }); }
      return;
    }

    // ===== 工作区原始文件（视频/图片/音频等媒体，文件页播放用） =====

    if (urlPath === '/api/raw' && method === 'GET') {
      const p = qp(req.url).path || '';
      const abs = projectResolve(p);
      if (!abs) { json(res, 403, { error: '路径越界' }); return; }
      let st;
      try { st = fs.statSync(abs); } catch { json(res, 404, { error: '路径不存在' }); return; }
      if (st.isDirectory()) { json(res, 400, { error: '是目录' }); return; }
      const ext = path.extname(abs).toLowerCase();
      const types = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'video/ogg', '.ogv': 'video/ogg', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
      sendFileRange(req, res, abs, { mime: types[ext] || 'application/octet-stream' });
      return;
    }

    // ===== 快捷指令 skill API =====
    if (urlPath === '/api/skills' && method === 'GET') { json(res, 200, skills.listSkills()); return; }
    if (urlPath === '/api/skills' && method === 'PUT') {
      const b = await readBody(req);
      const list = Array.isArray(b.skills) ? b.skills.filter(s => s && s.name && s.prompt).map((s, i) => ({ ...s, id: s.id || ('sk' + Date.now() + i) })) : config.defaultSkills;
      skills.saveSkills(list);
      json(res, 200, { ok: true });
      return;
    }

    // ===== Hermes 原生 skill API（扫描 ~/.hermes/skills）=====
    if (urlPath === '/api/hermes-skills' && method === 'GET') {
      json(res, 200, skills.scanHermesSkills().map(s => ({ id: s.id, cat: s.cat, name: s.name, desc: s.desc })));
      return;
    }

    // ===== 审批配置 API =====
    if (urlPath === '/api/approvals' && method === 'GET') { json(res, 200, skills.getApprovals()); return; }
    if (urlPath === '/api/approvals' && method === 'PUT') {
      const b = await readBody(req);
      const cur = skills.getApprovals();
      const next = {
        mode: ['all', 'danger', 'none'].includes(b.mode) ? b.mode : utils.approvalMode(cur),
        enabled: ['all', 'danger'].includes(b.mode) ? true : (b.mode === 'none' ? false : !!b.enabled),
        requireConfirm: ['all', 'danger'].includes(b.mode),
        dangerousKeywords: Array.isArray(b.dangerousKeywords) ? b.dangerousKeywords.filter(Boolean) : cur.dangerousKeywords,
      };
      skills.saveApprovals(next);
      json(res, 200, { ok: true });
      return;
    }

    // ===== MCP 服务列表（真连客户端；未配置时明确返回 configured:false）=====
    if (urlPath === '/api/mcp' && method === 'GET') {
      const servers = mcp.listServers();
      json(res, 200, { servers, configured: servers.length > 0, configPath: integrations.read().mcp || null });
      return;
    }

    // ===== 工作台自重启（交接式）：agent 或前端触发，2 秒后由独立进程拉起新壳 =====
    // 不许 agent 用 taskkill 杀全家——那会把自己宿主一起带走，重启没人执行
    if (urlPath === '/api/shell/restart' && method === 'POST') {
      const b = await readBody(req);
      // 归属会话：显式传参 > 正在 running 的会话（agent 自重启场景）> 最近会话
      let convId = b && b.convId;
      if (!convId) {
        const convs = store.listConversations();
        convId = ((convs.find(c => c.status === 'running')) || convs[0] || {}).id || null;
      }
      // 重启续跑：把「被中断那轮的用户问题」一起写进交接文件。
      // 只存 convId 的话，新壳起来手里没东西可续，只能发一句"如需继续直接说"把用户晾着。
      // 续跑次数用于防死循环：自动续跑那一轮若又触发重启，不再续第二次。
      let resumePrompt = '';
      let resumeAttempt = 0;
      let taskAnchor = '';
      let sourceTurn = 0;
      let prev = null;
      try {
        prev = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'restart-pending.json'), 'utf8'));
      } catch {}
      try {
        const c = convId && store.getConversation(convId);
        const msgs = (c && c.messages) || [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i] && msgs[i].role === 'user') { resumePrompt = String(msgs[i].content || '').trim(); break; }
        }
        // Task anchor = the FIRST user message of this conversation (the original goal).
        // Restart resume should re-pin it so the kernel knows what "finish the task" means.
        for (let i = 0; i < msgs.length; i++) {
          if (msgs[i] && msgs[i].role === 'user') { taskAnchor = String(msgs[i].content || '').trim().slice(0, 200); sourceTurn = i; break; }
        }
      } catch {}
      // 只有「当前这轮本身就是上次的自动续跑轮」才算续跑轮又重启（attempt+1，不再续）。
      // 之前只看 prev.phase==='resumed'：交接文件停在 resumed 后无人清理，
      // 于是下一次重启永远被当成续跑轮 → 不排队续跑 → 「重启完了不回复」。
      if (isResumeContinuing(prev, resumePrompt)) {
        resumeAttempt = (Number(prev.resumeAttempt) || 0) + 1;
      }
      try {
        writeJson(path.join(config.dataDir, 'restart-pending.json'), {
          convId, ts: Date.now(), resumePrompt, resumeAttempt, phase: 'pending',
          taskAnchor, sourceTurn,
        });
      } catch {}
      // 即时反馈：往会话落一条"重启中"，并把消息本体推给前端（只推通知看不到）
      if (convId) {
        try {
          const sysMsg = {
            role: 'assistant',
            content: '⟳ 工作台正在重启，服务将在一分钟内恢复并自动接着把话说完。',
            at: Date.now(), model: 'system', mode: 'system', rc: 0,
          };
          store.appendMessage(convId, sysMsg);
          wsBroadcast({ type: 'chat_msg', convId, role: 'assistant', text: sysMsg.content, model: 'system', mode: 'system' });
        } catch {}
      }
      const { spawn, execSync } = require('child_process');
      const repoRoot = path.join(config.dataDir, '..');

      // 平台分流（2026-11-17 线上事故）：旧实现无条件 spawn('cmd', ['/c', respawn.bat])，
      // 在 Linux 服务器上 cmd 根本不存在 → spawn ENOENT → 未捕获的 'error' 事件
      // 直接把整个 Node 壳干崩（exit 1 / FAILURE），systemd 3 秒后拉起 →
      // 用户看到的就是「跑着跑着没动突然断开连接，马上又好了」。
      // Windows 保留交接式 bat（宿主 Job Object 会收割子进程树，必须脱离）；
      // Linux systemd 下根本不需要交接进程——进程一退，Restart=on-failure 自动拉起。
      if (process.platform === 'win32') {
        // 交接：运行时生成 respawn.bat，由【Windows 计划任务】拉起新壳。
        // 为什么不用 detached cmd/node：WorkBuddy 等宿主的 Job Object 会收割
        // 整棵子进程树（cmd 也逃不掉），旧壳一退交接进程跟着死。
        // 计划任务注册进 Task Scheduler 服务后完全脱离本进程树，由服务拉起，
        // 任何宿主环境都能闭环。注册失败才降级 detached cmd（真实终端场景能活）。
        const batPath = path.join(config.dataDir, 'respawn.bat');
        const bat = [
          '@echo off',
          'cd /d ' + repoRoot,
          'set NO_PROXY=api.deepseek.com,ark.cn-beijing.volces.com,.volces.com,127.0.0.1,localhost',
          'set no_proxy=api.deepseek.com,ark.cn-beijing.volces.com,.volces.com,127.0.0.1,localhost',
          '"' + process.execPath + '" start.js --no-open >> "' + path.join(config.dataDir, 'respawn.log') + '" 2>&1',
        ].join('\r\n');
        try { fs.writeFileSync(batPath, bat, 'ascii'); } catch {}
        let viaTask = false;
        try {
          // schtasks 默认关闭：受限环境（如沙箱）会把 schtasks.exe 列入黑名单，
          // 一旦调用会直接终止整个 Node 进程，连降级路径都来不及执行。
          // 需要它脱离宿主进程树时，显式设 NOVA_USE_SCHTASKS=1 启用；否则走 detached cmd。
          if (process.env.NOVA_USE_SCHTASKS === '1') {
            // 同步注册：必须在本进程还活着时完成注册，服务才接管（schtasks 无秒级精度，最多等约 1 分钟）
            const t = new Date(Date.now() + 60 * 1000);
            const st = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
            execSync('schtasks /Create /F /TN NovaRespawn /SC ONCE /ST ' + st + ' /TR "cmd /c ' + batPath + '"',
              { stdio: 'ignore', timeout: 5000 });
            viaTask = true;
          }
        } catch (e) {
          console.log('[nova] schtasks 注册失败，降级 detached cmd：' + (e.message || e));
        }
        if (!viaTask) {
          const child = spawn('cmd', ['/c', batPath], { detached: true, stdio: 'ignore', windowsHide: true });
          // 关键兜底：spawn 失败必须吞掉，绝不能让 error 事件崩掉主进程。
          child.on('error', e => console.log('[nova] 交接进程启动失败：' + (e.message || e)));
          child.unref();
        }
        json(res, 200, { ok: true, restarting: true, convId, via: 'windows-handoff' });
        console.log('[nova] 收到重启请求（会话 ' + (convId || '-') + '），Windows 交接进程拉起新壳');
      } else if (process.env.INVOCATION_ID) {
        // Linux + systemd：本服务配了 Restart=on-failure，进程非 0 退出即被自动拉起。
        // 直接退出即可，不生成 bat、不 spawn 任何子进程，杜绝 ENOENT 崩壳。
        json(res, 200, { ok: true, restarting: true, convId, via: 'systemd' });
        console.log('[nova] 收到重启请求（会话 ' + (convId || '-') + '），交由 systemd 自动拉起');
        setTimeout(() => { try { process.exit(1); } catch {} }, 400);
      } else {
        // Linux 裸机/容器（非 systemd）：detached spawn node 拉起。
        const child = spawn(process.execPath, ['start.js', '--no-open'], {
          cwd: repoRoot, detached: true, stdio: 'ignore',
          env: Object.assign({}, process.env, { NO_PROXY: '*', no_proxy: '*' }),
        });
        child.on('error', e => console.log('[nova] 后台拉起新壳失败：' + (e.message || e)));
        child.unref();
        json(res, 200, { ok: true, restarting: true, convId, via: 'detached-node' });
        console.log('[nova] 收到重启请求（会话 ' + (convId || '-') + '），detached node 拉起新壳');
      }
      return;
    }

    // ===== TTS 语音合成 =====
    if (urlPath === '/api/tts' && method === 'POST' && tts) {
      const b = await readBody(req);
      const text = (b && b.text) ? String(b.text) : '';
      const voice = (b && b.voice) ? String(b.voice) : undefined;
      if (!text) { json(res, 400, { error: 'no text' }); return; }
      try {
        const { buffer, format } = await tts.synthesize(text, voice);
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': buffer.length,
          'Cache-Control': 'no-store',
        });
        res.end(buffer);
      } catch (e) {
        json(res, 502, { error: 'tts failed: ' + e.message });
      }
      return;
    }

    // ===== 媒体上传：体积上限 + 类型判定 + 索引（src/media.js） =====
    if (urlPath === '/api/upload' && method === 'POST') {
      if (!media) { json(res, 500, { error: '媒体存储未就绪' }); return; }
      try {
        const b = await readBody(req);
        const item = media.put({ name: b.name, mime: b.mime, data: b.data });
        json(res, 200, { ...item, url: item.url, mime: item.mime });
      } catch (e) {
        json(res, e.status || 500, { error: 'upload failed: ' + e.message });
      }
      return;
    }
    if (urlPath === '/api/media' && method === 'GET') {
      json(res, 200, { items: media ? media.list(Number(qp(req.url).limit) || 50) : [], maxBytes: media ? media.maxBytes : 0 });
      return;
    }
    if (urlPath === '/api/media/delete' && method === 'POST') {
      const b = await readBody(req);
      const r = media ? media.remove(b.id || b.stored) : { ok: false, error: '未就绪' };
      json(res, r.ok ? 200 : 404, r); return;
    }

    // ===== /api/files/*：对话里的附件气泡（info=元数据，download=取文件）=====
    // 为什么单独一组路由而不是复用 /uploads/：/uploads/ 只认数据卷里那一层目录，
    // 而"发文件"要发的是工作区里任意产物（pages/x.html、报告、导出表）。
    // 所以这里显式限定两个根：工作区 + 数据目录，其它路径一律 403——
    // 否则这个接口等于给对话开了一个任意文件读取口子。
    if ((urlPath === '/api/files/info' || urlPath === '/api/files/download') && method === 'GET') {
      const qf = qp(req.url);
      const raw = String(qf.path || '').trim();
      // 这里以前自己又维护了一份 roots 列表，和 fileRoots() 各走各的 ——
      // 两套解析基准不同，同一个相对路径在 /api/raw 能读、在这里 404。
      // 现在统一交给 resolveAllowedFileWhy：多根顺序探测 + 分清 403/404。
      const r0 = resolveAllowedFileWhy(raw);
      if (r0.error) {
        const code = r0.error === '路径不在允许范围内' ? 403 : (r0.error === '文件不存在' ? 404 : 400);
        json(res, code, { ok: false, error: r0.error });
        return;
      }
      const cand = r0.abs;
      fs.stat(cand, (err, st) => {
        if (err || !st || !st.isFile()) { json(res, 404, { ok: false, error: '文件不存在' }); return; }
        const name = path.basename(cand);
        const ext = path.extname(name).toLowerCase();
        const MIME = {
          '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
          '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
          '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
          '.js': 'text/javascript', '.css': 'text/css', '.xml': 'application/xml',
          '.pdf': 'application/pdf', '.zip': 'application/zip', '.png': 'image/png',
          '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
          '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4',
          '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        };
        const mime = MIME[ext] || 'application/octet-stream';
        if (urlPath === '/api/files/info') {
          json(res, 200, { ok: true, name, size: st.size, mime, ext });
          return;
        }
        const inline = ['1', 'true'].indexOf(String(qf.inline || '')) >= 0;
        const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
        const disp = (inline ? 'inline' : 'attachment')
          + "; filename*=UTF-8''" + encodeURIComponent(name)
          + '; filename="' + ascii + '"';
        sendFileRange(req, res, cand, { mime, headers: { 'Content-Disposition': disp } });
      });
      return;
    }

    // ===== /api/files/link：给产物签一个能直接点开的预览链接 =====
    // 交付 HTML / 图片时用这个：既不是 file:// 本机路径（用户点不开），
    // 也不用把主令牌拼进链接（那等于每发一次就泄露一次）。
    if (urlPath === '/api/files/link' && method === 'GET') {
      const qf = qp(req.url);
      const cand = resolveAllowedFile(String(qf.path || '').trim());
      if (!cand) { json(res, 403, { ok: false, error: '路径不在允许范围内' }); return; }
      const days = Math.min(Math.max(Number(qf.days) || 7, 1), 90);
      const exp = Date.now() + days * 86400 * 1000;
      // 优先用配置的对外地址：内核和 curl 都从回环地址调接口，按 Host 推会得到
      // 127.0.0.1:53988，用户那边根本打不开。
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || ('127.0.0.1:' + config.listenPort)).split(',')[0].trim();
      const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
      const base = config.publicUrl || (proto + '://' + host);
      const url = base + '/api/files/preview?p=' + encodeURIComponent(cand)
        + '&exp=' + exp + '&sig=' + previewSig(cand, exp);
      json(res, 200, { ok: true, url, expiresAt: exp, name: path.basename(cand), expiresInDays: days });
      return;
    }

    // ===== /uploads/* 静态文件（数据卷上传目录） =====
    if (urlPath.startsWith('/uploads/')) {
      const fname = path.basename(urlPath.slice('/uploads/'.length));
      const upDir = path.join(config.dataDir, 'uploads');
      const filePath = path.join(upDir, fname);
      if (!filePath.startsWith(upDir)) { res.writeHead(403); res.end('Forbidden'); return; }
      const ext = path.extname(fname).toLowerCase();
      const types = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'video/ogg', '.ogv': 'video/ogg', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg' };
      // 走 Range：readFile 整读会让播放器拖不动进度条，大视频还白占一次内存
      sendFileRange(req, res, filePath, { mime: types[ext] || 'application/octet-stream' });
      return;
    }

    // ===== 插件路由分发（在 dsh 兜底之前，让插件 API 先命中）=====
    if (plugins) {
      const handled = await plugins.handleHttp(req, res, { urlPath, method, json, readBody, qp });
      if (handled) return;
    }

    // ===== dsh 后端 API 兜底转发：已插件化（plugins/proxies 的 apiFallback 路由，priority 999）=====

    // ===== 静态文件 =====
    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
      res.end(typeof getIndexHtml === 'function' ? getIndexHtml(req) : (indexHtml || ''));
      return;
    }
    let filePath = path.join(config.webDir, urlPath);
    if (!filePath.startsWith(config.webDir)) { res.writeHead(403); res.end('Forbidden'); return; }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not Found'); return; }
      const ext = path.extname(filePath);
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
      res.end(data);
    });
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch((e) => {
      console.error('[http] 未处理异常:', e.stack || e.message);
      if (!res.headersSent) json(res, 500, { error: '内部错误: ' + (e.message || String(e)) });
      else { try { res.end(); } catch {} }
    });
  });

  return server;
};