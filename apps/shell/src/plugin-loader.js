// ============================================================
// Nova — 插件加载器
//
// 约定：plugins/<name>/index.js 导出
//   {
//     name, version, desc,
//     depends: ['tasks'],              // 依赖的插件名（先于本插件 init）
//     init(ctx) → api                  // ctx 见下；返回的服务实例存入 registry
//     routes: [{ method, path, prefix?, handler }]   // HTTP 路由（path 支持 :param）
//     wsTypes: { <msgType>: (msg, ws) => {} }        // 接管的 WS 消息类型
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

function createPluginLoader(core) {
  const registry = {};      // name -> init 返回的 api
  const plugins = [];       // { name, manifest, api }
  const routeTable = [];    // 聚合后的 HTTP 路由
  const wsTable = {};       // msgType -> handler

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

  function loadAll() {
    const dir = path.join(__dirname, '..', 'plugins');
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => !n.startsWith('.')); } catch { return; }

    const manifests = [];
    for (const name of names) {
      const entry = path.join(dir, name, 'index.js');
      if (!fs.existsSync(entry)) continue;
      if (!isEnabled(name)) { console.log(`[plugins] ${name} 已禁用，跳过`); continue; }
      try {
        const manifest = require(entry);
        manifest.name = manifest.name || name;
        manifests.push(manifest);
      } catch (e) {
        console.log(`[plugins] ${name} 加载失败: ${e.message}`);
      }
    }

    const order = [];
    topoLoad(manifests, new Set(), new Set(), order);

    for (const m of order) {
      if (m.skip) continue;
      try {
        const ctx = {
          ...core,
          broadcast: core.broadcast,
          plugins: registry,
        };
        const api = m.init ? m.init(ctx) : {};
        registry[m.name] = api;
        plugins.push({ name: m.name, version: m.version || '', desc: m.desc || '', api });

        for (const r of m.routes || []) routeTable.push({ ...r, plugin: m.name });
        for (const [type, fn] of Object.entries(m.wsTypes || {})) wsTable[type] = fn;

        console.log(`[plugins] ✓ ${m.name}${m.version ? ' v' + m.version : ''} — ${m.desc || ''}`);
      } catch (e) {
        console.log(`[plugins] ✗ ${m.name} init 失败: ${e.message}`);
      }
    }
    console.log(`[plugins] 共 ${plugins.length} 个插件，${routeTable.length} 条路由`);
    wsCtx = { ...core, broadcast: core.broadcast, plugins: registry };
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
      if (r.method !== method) continue;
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
    return plugins.map(p => ({ name: p.name, version: p.version, desc: p.desc, routes: routeTable.filter(r => r.plugin === p.name).length }));
  }

  function get(name) { return registry[name] || null; }

  return { loadAll, handleHttp, handleWs, list, get, isEnabled, setEnabled };
}

module.exports = { createPluginLoader };
