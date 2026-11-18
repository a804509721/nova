// ============================================================
// Nova — 插件加载器
//
// 约定：plugins/<name>/index.js 导出
//   {
//     name, version, desc,
//     depends: ['tasks'],              // 依赖的插件名（先于本插件 init）
//     init(ctx) → api                  // ctx 见下；返回的服务实例存入 registry
//     routes: [{ method, path, prefix?, priority?, handler }]  // HTTP 路由（path 支持 :param；
//                                      //   method 可为 '*'；priority 小者先命中，默认 100）
//     wsTypes: { <msgType>: (msg, ws) => {} }        // 接管的 WS 消息类型
//     handleRaw(req, res, {urlPath, method}) → bool  // 早期 raw 分发（反代类插件用，
//                                      //   先于核心 API 命中，直接操作 req/res 流）
//     handleUpgrade(req, socket, head, pathname) → bool // WS 升级转发（如 dsh 实时连接）
//   }
//
// init(ctx) 的 ctx：
//   { config, store, models, agents, skills, llm, utils,
//     broadcast(jsonObj),             // 广播给所有前端 WS
//     plugins: { <name>: api }        // 依赖插件 init 返回的实例
//   }
//
// 开关：data/plugins.json 存 { "<name>": { enabled: false } }；
//       文件不存在或无记录 = 默认启用。
// 顺序：先按 depends 拓扑排序再 init；成环/缺依赖报错跳过该插件。
// ============================================================
const fs = require('fs');
const path = require('path');
const sdk = require('./plugin-sdk');

// 进程级单例护栏：多个 loader 实例共用一套 handler，每个只给自己目录下的事件记账
const guard = { installed: false, entries: [] };
function installProcessGuard(dirsFn, record) {
  if (!guard.entries.some(e => e.dirsFn === dirsFn)) guard.entries.push({ dirsFn, record });
  if (guard.installed) return;
  guard.installed = true;
  const handle = (kind) => (err) => {
    const stack = (err && err.stack) || String(err);
    const msg = `${kind}: ${err && err.message ? err.message : err}`;
    let matched = false;
    for (const e of guard.entries) {
      let dirs = [];
      try { dirs = e.dirsFn() || []; } catch {}
      if (!sdk.classifyCrash(stack, dirs)) continue;
      matched = true;
      e.record(sdk.classifyCrash(stack, dirs).name, 'runtime', msg);
    }
    if (!matched) {
      console.error(`[plugins] ${kind}（非插件代码，保持原行为）:`, err);
      process.exitCode = 1;
    }
  };
  process.on('uncaughtException', handle('uncaughtException'));
  process.on('unhandledRejection', handle('unhandledRejection'));
}

function createPluginLoader(core) {
  const registry = {};      // name -> init 返回的 api
  const plugins = [];       // { name, manifest, api }
  const routeTable = [];    // 聚合后的 HTTP 路由
  const wsTable = {};       // msgType -> handler
  const rawHandlers = [];   // 早期 raw 分发（反代类，先于核心 API）
  const upgradeHandlers = []; // WS 升级转发

  function configPath() { return path.join(core.config.dataDir, 'plugins.json'); }

  function isEnabled(name) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
      if (cfg[name] && cfg[name].enabled === false) return false;
    } catch {}
    return true;
  }

  function setEnabled(name, enabled) {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch {}
    cfg[name] = { ...(cfg[name] || {}), enabled: !!enabled };
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
  }

  // 依赖拓扑排序（DFS）
  function topoLoad(all, loaded, visiting, order) {
    for (const m of all) {
      if (loaded.has(m.name) || visiting.has(m.name)) continue;
      visiting.add(m.name);
      for (const d of m.depends || []) {
        const dep = all.find(x => x.name === d);
        if (!dep) { console.log(`[plugins] ${m.name} 依赖的插件 ${d} 不存在，跳过`); m.skip = true; continue; }
        topoLoad([dep], loaded, visiting, order);
      }
      visiting.delete(m.name);
      loaded.add(m.name);
      order.push(m);
    }
  }

  // ---- 失败账本：坏插件只在这里留一条，不影响其它插件和工作台启动 ----
  const failures = [];   // { name, stage, error, at }
  let rootsCache = [];

  function recordFailure(name, stage, err) {
    const msg = (err && (err.message || String(err))) || '未知错误';
    failures.push({ name, stage, error: msg, at: new Date().toISOString() });
    console.log(`[plugins] ✗ ${name} ${stage} 失败: ${msg}`);
  }

  // ---- 崩溃护栏 ----
  // 插件在定时器/回调里抛出没人接的异常，Node 默认会杀掉整个进程——那就是"一个坏插件拖垮工作台"。
  // 只拦"栈里出现插件目录"的错误：记进失败账本，进程继续跑；核心代码的错误照旧标记失败退出（不掩盖 bug）。
  function installCrashGuard() {
    return installProcessGuard(() => sdk.pluginRoots(core.config).map(r => r.dir), recordFailure);
  }

  function status() {
    return {
      roots: sdk.pluginRoots(core.config),
      loaded: plugins.map(p => ({ name: p.name, version: p.version, desc: p.desc, kind: p.kind, dir: p.dir })),
      routes: routeTable.length,
      failures: failures.slice(),
    };
  }

  function scaffold(name, opts = {}) {
    return sdk.scaffold(name, { config: core.config, ...opts });
  }

  // 扫描所有根目录：仓内 → 用户目录（同名时用户目录覆盖仓内，方便改别人的插件）
  function scan() {
    const roots = sdk.pluginRoots(core.config);
    rootsCache = roots;
    const found = new Map();   // name -> { name, dir, kind, manifestFile }
    for (const root of roots) {
      let entries = [];
      try { entries = fs.readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        if (!sdk.isPluginName(ent.name)) { recordFailure(ent.name, 'manifest', `目录名不合法（要求 ${sdk.NAME_RE}）`); continue; }
        if (!fs.existsSync(path.join(root.dir, ent.name, 'index.js'))) continue;
        const prev = found.get(ent.name);
        if (prev && prev.kind === 'user') continue;
        if (prev) console.log(`[plugins] ${ent.name} 用户目录版本覆盖仓内版本`);
        found.set(ent.name, { name: ent.name, dir: path.join(root.dir, ent.name), kind: root.kind });
      }
    }
    return [...found.values()];
  }

  // 读一处插件：manifest 校验 → require → 合并 plugin.json
  function readManifest(item) {
    let declared = {};
    const mf = path.join(item.dir, 'plugin.json');
    if (fs.existsSync(mf)) {
      try { declared = JSON.parse(fs.readFileSync(mf, 'utf8')); }
      catch (e) { throw new sdk.PluginError('manifest', item.name, `plugin.json 不是合法 JSON：${e.message}`); }
      if (declared.name && declared.name !== item.name) throw new sdk.PluginError('manifest', item.name, `plugin.json 里的 name（${declared.name}）与目录名不一致`);
    }

    let mod;
    try { mod = require(path.join(item.dir, 'index.js')); }
    catch (e) { throw new sdk.PluginError('require', item.name, e.message); }
    if (mod && mod.__esModule && mod.default) mod = mod.default;

    const merged = { ...declared, ...mod, name: item.name };
    const v = sdk.validateManifest(merged, item.name);
    if (!v.ok) throw new sdk.PluginError('validate', item.name, v.errors.join('；'));
    v.manifest.kind = item.kind;
    v.manifest.dir = item.dir;
    return v.manifest;
  }

  // init 可能是同步，也可能返回 Promise。异步的给 5 秒上限，且绝不 unhandledRejection。
  function runInit(m, ctx) {
    let ret;
    try { ret = m.init ? m.init(ctx) : {}; }
    catch (e) { recordFailure(m.name, 'init', e); return { pending: false, api: null, failed: true }; }
    if (!ret || typeof ret.then !== 'function') return { pending: false, api: ret || {} };

    let settled = false;
    const done = (api, err) => {
      if (settled) return;
      settled = true;
      if (err) { recordFailure(m.name, 'init', err); return; }
      try { register(m, api || {}); } catch (e) { recordFailure(m.name, 'init', e); }
    };
    Promise.race([
      Promise.resolve(ret),
      new Promise((_, rej) => setTimeout(() => rej(new Error('init 超时（5s）')), 5000)),
    ]).then(api => done(api, null), err => done(null, err));
    return { pending: true };
  }

  function register(m, api) {
    registry[m.name] = api;
    plugins.push({ name: m.name, version: m.version || '', desc: m.desc || '', kind: m.kind, dir: m.dir, api });
    for (const r of m.routes || []) routeTable.push({ ...r, plugin: m.name });
    for (const [type, fn] of Object.entries(m.wsTypes || {})) wsTable[type] = fn;
    if (typeof m.handleRaw === 'function') rawHandlers.push({ plugin: m.name, fn: m.handleRaw });
    if (typeof m.handleUpgrade === 'function') upgradeHandlers.push({ plugin: m.name, fn: m.handleUpgrade });
    console.log(`[plugins] ✓ ${m.name}${m.version ? ' v' + m.version : ''}（${m.kind}）${m.desc ? ' — ' + m.desc : ''}`);
  }

  function loadAll() {
    failures.length = 0;
    installCrashGuard();
    try { sdk.ensureSdkShim(core.config); } catch {}

    const items = scan();
    const manifests = [];
    for (const item of items) {
      if (!isEnabled(item.name)) { console.log(`[plugins] ${item.name} 已禁用，跳过`); continue; }
      try { manifests.push(readManifest(item)); }
      catch (e) { recordFailure(item.name, e.stage || 'manifest', e); }
    }

    const order = [];
    topoLoad(manifests, new Set(), new Set(), order);

    for (const m of order) {
      if (m.skip) { recordFailure(m.name, 'init', '依赖缺失，已跳过'); continue; }
      const ctx = { ...core, broadcast: core.broadcast, plugins: registry, sdk };
      const r = runInit(m, ctx);
      if (r.pending || r.failed) continue;
      try { register(m, r.api); } catch (e) { recordFailure(m.name, 'init', e); }
    }
    finish();
  }

  function finish() {
    routeTable.sort((a, b) => (a.priority || 100) - (b.priority || 100));
    wsCtx = { ...core, broadcast: core.broadcast, plugins: registry, sdk };
    console.log(`[plugins] 共 ${plugins.length} 个插件，${routeTable.length} 条路由` + (failures.length ? `，${failures.length} 个失败` : ''));
  }

  // 热重载：先 dispose 旧实例，清空路由/WS 表并失效 require 缓存，再 loadAll。
  // 插件若持有定时器，应在 init 返回的 api 上暴露 dispose()。
  function reloadAll() {
    for (const p of plugins) {
      try { if (p.api && typeof p.api.dispose === 'function') p.api.dispose(); } catch (e) { console.log(`[plugins] ${p.name} dispose 失败: ${e.message}`); }
    }
    for (const k of Object.keys(registry)) delete registry[k];
    for (const k of Object.keys(wsTable)) delete wsTable[k];
    plugins.length = 0; routeTable.length = 0; rawHandlers.length = 0; upgradeHandlers.length = 0;
    const dirs = sdk.pluginRoots(core.config).map(r => r.dir);
    for (const k of Object.keys(require.cache)) {
      if (dirs.some(d => k.startsWith(d))) { try { delete require.cache[k]; } catch {} }
    }
    loadAll();
    return { enabled: plugins.length, routes: routeTable.length, failures: failures.slice() };
  }

  // 早期 raw 分发：先于核心 API 调用（反代类插件需要在核心路由前拦截，如 novel 的 /api/files/*）
  async function handleHttpEarly(req, res, kit) {
    for (const h of rawHandlers) {
      try {
        const handled = await h.fn(req, res, kit);
        if (handled) return true;
      } catch (e) {
        console.log(`[plugins] ${h.plugin} handleRaw 错误: ${e.message}`);
        return true;
      }
    }
    return false;
  }

  // WS 升级转发：命中返回 true
  function handleUpgrade(req, socket, head, pathname) {
    for (const h of upgradeHandlers) {
      try {
        if (h.fn(req, socket, head, pathname)) return true;
      } catch (e) {
        console.log(`[plugins] ${h.plugin} upgrade 错误: ${e.message}`);
        return true;
      }
    }
    return false;
  }

  // HTTP 分发：核心路由未命中时调用。命中返回 true。
  async function handleHttp(req, res, kit) {
    const { urlPath, method, json, readBody, qp } = kit;
    const fullKit = {
      ...kit,
      // 核心服务直接可解构：store / models / agents / skills / llm / utils / config / broadcast
      config: core.config, store: core.store, models: core.models,
      agents: core.agents, skills: core.skills, llm: core.llm, utils: core.utils,
      broadcast: core.broadcast,
      plugins: registry,
    };
    for (const r of routeTable) {
      if (r.method !== '*' && r.method !== method) continue;
      if (r.prefix) {
        if (!urlPath.startsWith(r.prefix)) continue;
      } else if (r.path) {
        // 支持 :param 段
        const pp = r.path.split('/').filter(Boolean);
        const up = urlPath.split('/').filter(Boolean);
        if (pp.length !== up.length) continue;
        const params = {};
        let ok = true;
        for (let i = 0; i < pp.length; i++) {
          if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(up[i]);
          else if (pp[i] !== up[i]) { ok = false; break; }
        }
        if (!ok) continue;
        kit.params = params;
      } else continue;

      try {
        const handled = await r.handler(req, res, { ...fullKit, body: r.method !== 'GET' ? await readBody(req) : null, query: qp(req.url) });
        if (handled !== false) return true;
      } catch (e) {
        console.log(`[plugins] ${r.plugin} 路由错误: ${e.message}`);
        if (!res.headersSent) json(res, 500, { error: e.message });
        return true;
      }
    }
    return false;
  }

  // WS 分发：命中插件消息类型返回 true。handler 签名 fn(msg, ws, ctx)
  function handleWs(msg, ws, ctx) {
    const fn = wsTable[msg.type];
    if (!fn) return false;
    try { fn(msg, ws, wsCtx || ctx); } catch (e) { console.log(`[plugins] WS ${msg.type} 处理错误: ${e.message}`); }
    return true;
  }

  let wsCtx = null; // init 阶段构建好的 ctx，供 WS handler 使用

  function list() {
    return plugins.map(p => ({ name: p.name, version: p.version, desc: p.desc, kind: p.kind || 'builtin', routes: routeTable.filter(r => r.plugin === p.name).length }));
  }

  function get(name) { return registry[name] || null; }

  return { loadAll, reloadAll, handleHttp, handleHttpEarly, handleUpgrade, handleWs, list, get, isEnabled, setEnabled, status, failures: () => failures.slice(), scaffold, sdk };
}

module.exports = { createPluginLoader };
