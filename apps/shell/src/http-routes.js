// ============================================================
// 知行 — HTTP 路由层
// 只做分发：解析请求 → 调用 store / models / skills 服务 → JSON 响应
// 依赖注入：factory({ config, store, models, skills, utils, indexHtml }) → httpServer
// ============================================================
const http = require('http');
const fs = require('fs');
const path = require('path');

module.exports = function createHttpRoutes({ config, store, models, skills, tasks, cron, utils, indexHtml, tts, nodes, llm, longrun }) {
  const { readBody, qp, json, readJson, writeJson } = utils;
  // 上游反代透传前清理响应头：过滤 null/undefined 值，防止 writeHead 抛 ERR_HTTP_INVALID_HEADER_VALUE 把主进程带崩(整个知行掉线)
  function cleanHeaders(headers) {
    const out = {};
    if (!headers || typeof headers !== 'object') return out;
    for (const k of Object.keys(headers)) { const v = headers[k]; if (v !== undefined && v !== null) out[k] = v; }
    return out;
  }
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
  // 项目内路径安全解析（禁止越界到当前项目根之外）
  function projectResolve(p) {
    const root = currentProjectRoot();
    const abs = path.resolve(root, String(p || '').replace(/^\/+/, ''));
    if (abs !== root && !abs.startsWith(root + path.sep)) return null;
    return abs;
  }

  const server = http.createServer(async (req, res) => {
    // CORS（App 原生壳 / 局域网访问）
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const urlPath = req.url.split('?')[0];
    const method = req.method;

    // ===== 对外 LLM 网关端点（协议转换）=====
    if (gw && (urlPath === '/v1/chat/completions' || urlPath === '/v1/messages') && method === 'POST') {
      const body = await readBody(req);
      if (gw.route(req, res, urlPath, body)) return;
    }

    // ===== 小说工作台反代：/novel/* → 172.17.0.1:8888 (webnovel dashboard) =====
    const NOVEL_API = ['project/info','story-runtime/health','chapters','entities','relationships','relationship-events','stats/chapter-trend','commits','contracts/summary','env-status','env-status/probe','state-changes','aliases','overrides','debts','debt-events','invalid-facts','rag-queries','scenes','reading-power','files/tree','files/read'];
    const isNovelApi = urlPath.startsWith('/api/') && NOVEL_API.some(p => urlPath === '/api/' + p || urlPath.startsWith('/api/' + p + '/'));
    if (isNovelApi || urlPath === '/novel' || urlPath.startsWith('/novel/')) {
      const upstreamPort = 8888;
      const targetPath = (isNovelApi ? urlPath : (urlPath === '/novel' ? '/' : urlPath.slice('/novel'.length)));
      const target = { host: '172.17.0.1', port: upstreamPort, path: targetPath + (req.url.split('?')[1] ? '?' + req.url.split('?')[1] : ''), method: req.method, headers: { ...req.headers, host: '172.17.0.1:' + upstreamPort, connection: 'close' } };
      const proxy = http.request(target, (pres) => {
        res.writeHead(pres.statusCode, cleanHeaders(pres.headers));
        pres.pipe(res);
      });
      proxy.on('error', () => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('小说工作台服务未启动（8888 端口）'); });
      req.pipe(proxy);
      return;
    }

    // ===== DeepSeek Harness (dsh) 反代：/dsh/* → 172.17.0.1:3080 (宿主 dsh web) =====
    if (urlPath === '/dsh' || urlPath.startsWith('/dsh/')) {
      const targetPath = (urlPath === '/dsh' ? '/' : urlPath.slice('/dsh'.length));
      const qs = req.url.split('?')[1];
      const target = { host: '172.18.0.1', port: 33081, path: targetPath + (qs ? '?' + qs : ''), method: method, headers: { ...req.headers, host: '172.18.0.1:33081', connection: 'close' } };
      const proxy = http.request(target, (pres) => {
        const ct = String(pres.headers['content-type'] || '');
        // dsh SPA 资源(<script src="/assets/...">、boot 里 "/plugins/...")全是绝对根路径, iframe 嵌入会请求知行根路径→404白屏。
        // 对 HTML 文档响应做 rewrite:前缀 /dsh + 加 /dsh 前缀, 使子资源走回知行 /dsh/ 反代。
        if (ct.includes('text/html')) {
          let buf = '';
          pres.on('data', c => buf += c);
          pres.on('end', () => {
            // rewrite HTML 中的绝对资源路径 /assets /plugins 等 → /dsh 前缀
            const newBody = buf.replace(/(["'`=\s])(\/(?:assets|plugins|manifest\.webmanifest|favicon\.svg)\b)/g, '$1/dsh$2');
            const headers = { ...pres.headers };
            headers['content-length'] = Buffer.byteLength(newBody); // 显式重算, 不能 delete(会报 ERR_HTTP_INVALID_HEADER_VALUE)
            delete headers['transfer-encoding']; // 改为定长响应
            delete headers['content-encoding']; // body 已是解压缩原文
            res.writeHead(pres.statusCode, cleanHeaders(headers));
            res.end(newBody);
          });
          return;
        }
        res.writeHead(pres.statusCode, cleanHeaders(pres.headers));
        pres.pipe(res);
      });
      proxy.on('error', () => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('dsh 服务未启动（宿主机 3080 端口）'); });
      req.pipe(proxy);
      return;
    }

    // ===== 小说书架反代：/api/library/* → 172.17.0.1:53890 (宿主机书架服务) =====
    if (urlPath.startsWith('/api/library/')) {
      const targetPath = '/library' + urlPath.slice('/api/library'.length);
      const qs = req.url.split('?')[1];
      const target = { host: '172.17.0.1', port: 53890, path: targetPath + (qs ? '?' + qs : ''), method: method, headers: { ...req.headers, host: '172.17.0.1:53890', connection: 'close' } };
      const proxy = http.request(target, (pres) => { res.writeHead(pres.statusCode, cleanHeaders(pres.headers)); pres.pipe(res); });
      proxy.on('error', () => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('书架服务未启动（53890）'); });
      req.pipe(proxy);
      return;
    }

    // ===== 会话 API =====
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
      if (method === 'DELETE') { store.deleteConversation(id); json(res, 200, { ok: true }); return; }
    }

    // ===== 通知 API =====
    if (urlPath === '/api/notifications' && method === 'GET') { json(res, 200, store.listNotifications()); return; }
    if (urlPath === '/api/notifications/read' && method === 'POST') { store.markNotificationsRead(); json(res, 200, { ok: true }); return; }

    // ===== 记忆库 API =====
    if (urlPath === '/api/memory' && method === 'GET') { json(res, 200, store.listMemory()); return; }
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

    // ===== 后台任务 API =====
    if (urlPath === '/api/tasks' && method === 'GET') { json(res, 200, tasks.listTasks()); return; }
    if (urlPath === '/api/tasks' && method === 'POST') {
      const b = await readBody(req);
      const mc = models.findModel(b.model) || models.findModel('codex');
      if (!mc) { json(res, 400, { error: '模型不存在' }); return; }
      const prompt = String(b.prompt || '').trim();
      if (!prompt) { json(res, 400, { error: 'prompt 不能为空' }); return; }
      const convId = (b.convId && store.getConversation(b.convId)) ? b.convId : store.createConversation().id;
      store.appendMessage(convId, { role: 'user', content: prompt, at: Date.now(), model: mc.id, mode: 'task' });
      const task = tasks.enqueue({ model: mc.id, prompt, convId });
      json(res, 200, task);
      return;
    }
    if (urlPath.startsWith('/api/tasks/')) {
      const seg = urlPath.split('/').slice(3).filter(Boolean); // [id, action?]
      const id = seg[0];
      const action = seg[1];
      if (method === 'GET' && !action) {
        const t = tasks.getTask(id);
        if (!t) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, t);
        return;
      }
      if (method === 'DELETE' && !action) { tasks.remove(id); json(res, 200, { ok: true }); return; }
      if (method === 'POST' && action === 'cancel') { tasks.cancel(id); json(res, 200, { ok: true }); return; }
      if (method === 'POST' && action === 'retry') {
        const t = tasks.retry(id);
        if (!t) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, t);
        return;
      }
    }

    // ===== 定时任务 API =====
    if (urlPath === '/api/schedule' && method === 'GET') { json(res, 200, cron.list()); return; }
    if (urlPath === '/api/schedule' && method === 'POST') {
      const b = await readBody(req);
      try { json(res, 200, cron.create(b)); }
      catch (e) { json(res, 400, { error: e.message }); }
      return;
    }
    if (urlPath.startsWith('/api/schedule/')) {
      const id = urlPath.split('/')[3];
      if (method === 'PUT') {
        const b = await readBody(req);
        const s = cron.update(id, b);
        if (!s) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, s);
        return;
      }
      if (method === 'DELETE') { cron.remove(id); json(res, 200, { ok: true }); return; }
    }

    // ===== 长跑模式 API（目标驱动多轮自主运转）=====
    if (urlPath === '/api/longrun/start' && method === 'POST') {
      const b = await readBody(req);
      if (!longrun || !longrun.start) { json(res, 500, { error: 'longrun 服务未就绪' }); return; }
      const mc = models.findModel(b.model || 'nova-kernel');
      if (!mc) { json(res, 400, { error: '找不到模型 ' + (b.model || 'nova-kernel') }); return; }
      const r = longrun.start({
        convId: b.convId, goal: b.goal, mc,
        maxRounds: b.maxRounds, maxMinutes: b.maxMinutes, push: !!b.push,
      });
      json(res, r.ok ? 200 : 400, r);
      return;
    }
    if (urlPath === '/api/longrun/stop' && method === 'POST') {
      const b = await readBody(req);
      json(res, 200, longrun ? longrun.stop(b.convId, b.reason) : { ok: false });
      return;
    }
    if (urlPath === '/api/longrun/answer' && method === 'POST') {
      const b = await readBody(req);
      json(res, 200, longrun ? longrun.answer(b.convId, b.answer) : { ok: false });
      return;
    }
    if (urlPath === '/api/longrun/list' && method === 'GET') {
      json(res, 200, longrun ? longrun.list() : []);
      return;
    }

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
      const mc = (b.model && models.findModel(b.model)) || models.findModel(rendered.template.model) || models.findModel('codex');
      if (!mc) { json(res, 400, { error: '模型不存在' }); return; }
      const convId = (b.convId && store.getConversation(b.convId)) ? b.convId : store.createConversation().id;
      store.appendMessage(convId, { role: 'user', content: prompt, at: Date.now(), model: mc.id, mode: 'task' });
      const task = tasks.enqueue({ model: mc.id, prompt, convId });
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
          execSync('git config user.email zhixing@localhost', { cwd: dir });
          execSync('git config user.name zhixing', { cwd: dir });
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
    if (urlPath === '/api/models') { json(res, 200, models.listPublic()); return; }
    if (urlPath === '/api/nodes') { json(res, 200, nodes.listNodes()); return; }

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
        const total = { calls: rows.length, inTokens: 0, outTokens: 0, cost: 0, fallbacks: 0 };
        const byModel = {}, byBase = {};
        rows.forEach(r => {
          total.inTokens += +r.inTokens || 0; total.outTokens += +r.outTokens || 0;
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
      try {
        const buf = fs.readFileSync(abs);
        res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        res.end(buf);
      } catch (e) { json(res, 500, { error: '读取失败: ' + e.message }); }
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
        enabled: !!b.enabled,
        requireConfirm: !!b.requireConfirm,
        dangerousKeywords: Array.isArray(b.dangerousKeywords) ? b.dangerousKeywords.filter(Boolean) : cur.dangerousKeywords,
      };
      skills.saveApprovals(next);
      json(res, 200, { ok: true });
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

    // ===== 视频/文件上传：存到数据卷 uploads，返回可访问 URL =====
    if (urlPath === '/api/upload' && method === 'POST') {
      try {
        const b = await readBody(req);
        const rawName = String(b.name || 'file').replace(/[\\\/:*?"<>|]/g, '_').trim().slice(0, 80) || 'file';
        const dataStr = String(b.data || '');
        if (!dataStr) { json(res, 400, { error: 'empty data' }); return; }
        const buf = Buffer.from(dataStr, 'base64');
        const mime = String(b.mime || 'application/octet-stream');
        const upDir = path.join(config.dataDir, 'uploads');
        if (!fs.existsSync(upDir)) fs.mkdirSync(upDir, { recursive: true });
        const fname = Date.now().toString(36) + '_' + rawName;
        fs.writeFileSync(path.join(upDir, fname), buf);
        json(res, 200, { url: '/uploads/' + fname, mime });
      } catch (e) { json(res, 500, { error: 'upload failed: ' + e.message }); }
      return;
    }

    // ===== /uploads/* 静态文件（数据卷上传目录） =====
    if (urlPath.startsWith('/uploads/')) {
      const fname = path.basename(urlPath.slice('/uploads/'.length));
      const upDir = path.join(config.dataDir, 'uploads');
      const filePath = path.join(upDir, fname);
      if (!filePath.startsWith(upDir)) { res.writeHead(403); res.end('Forbidden'); return; }
      fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404); res.end('Not Found'); return; }
        const ext = path.extname(fname).toLowerCase();
        const types = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'video/ogg', '.ogv': 'video/ogg', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg' };
        res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
        res.end(data);
      });
      return;
    }

    // ===== dsh 后端 API 兜底转发：/api/ 开头但未被知行精确匹配的路由（如 dsh 的 /api/respond、/api/schema、/api/config 等），转发到宿主 dsh。
    // 知行的 /api/* 已在上方全部精确 return，至此未 return 说明是 dsh 的 API。（WebSocket /api/events.* 在 ws-handler 单独处理）
    if (urlPath === '/api' || urlPath.startsWith('/api/')) {
      const qs = req.url.split('?')[1];
      const target = { host: '172.18.0.1', port: 33081, path: urlPath + (qs ? '?' + qs : ''), method: method, headers: { ...req.headers, host: '172.18.0.1:33081', connection: 'close' } };
      const proxy = http.request(target, (pres) => { res.writeHead(pres.statusCode, cleanHeaders(pres.headers)); pres.pipe(res); });
      proxy.on('error', () => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('dsh API 不可用'); });
      req.pipe(proxy);
      return;
    }

    // ===== 静态文件 =====
    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
      res.end(indexHtml);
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
  });

  return server;
};