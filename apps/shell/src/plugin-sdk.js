// ============================================================
// Nova Plugin SDK —— 第三方写插件只需要这一个文件
//
// 一个插件 = 一个目录：
//   ~/.nova/plugins/<name>/
//     plugin.json    清单（name/version/desc/depends/enabledByDefault）
//     index.js       module.exports = definePlugin({ init, routes, wsTypes })
//     README.md      可选
//
// 目录里 index.js 加载失败、清单不合法、init 抛错——都只记一条失败，
// 其它插件照常加载，工作台照常起来（见 plugin-loader.js 的 failures）。
//
// 命令行走 scaffold()：POST /api/plugins/scaffold {"name":"xxx"}
// ============================================================
const fs = require('fs');
const path = require('path');

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const STAGES = ['manifest', 'require', 'validate', 'init', 'runtime'];

class PluginError extends Error {
  constructor(stage, name, message) {
    super(`[${stage}] ${name}: ${message}`);
    this.stage = stage;
    this.pluginName = name;
  }
}

function pluginRoots(config) {
  const roots = [];
  // 测试/多环境可用 config.pluginDirs 指定内置根，避免碰到仓内真实插件
  if (config && Array.isArray(config.pluginDirs)) {
    config.pluginDirs.forEach((d, i) => roots.push({ kind: i === 0 ? 'builtin' : `extra${i}`, dir: d }));
  } else {
    roots.push({ kind: 'builtin', dir: path.join(__dirname, '..', 'plugins') });
  }
  if (config && config.dataDir) roots.push({ kind: 'user', dir: path.join(config.dataDir, 'plugins') });
  return roots;
}

function isPluginName(n) { return typeof n === 'string' && NAME_RE.test(n); }

// 校验清单 + 代码导出的合并结果。返回 { ok, errors, manifest }
function validateManifest(m, fallbackName) {
  const errors = [];
  if (!m || typeof m !== 'object') return { ok: false, errors: ['导出不是对象'], manifest: null };

  const name = m.name || fallbackName;
  if (!isPluginName(name)) errors.push(`name 不合法（要求 ${NAME_RE}）：${name}`);
  if (m.version != null && typeof m.version !== 'string') errors.push('version 必须是字符串');
  if (m.desc != null && typeof m.desc !== 'string') errors.push('desc 必须是字符串');
  if (m.init != null && typeof m.init !== 'function') errors.push('init 必须是函数');

  if (m.depends != null) {
    if (!Array.isArray(m.depends) || m.depends.some(d => !isPluginName(d))) errors.push('depends 必须是插件名数组');
  }

  if (m.routes != null) {
    if (!Array.isArray(m.routes)) errors.push('routes 必须是数组');
    else m.routes.forEach((r, i) => {
      if (!r || typeof r !== 'object') return errors.push(`routes[${i}] 不是对象`);
      if (typeof r.handler !== 'function') errors.push(`routes[${i}].handler 必须是函数`);
      if (r.method != null && typeof r.method !== 'string') errors.push(`routes[${i}].method 必须是字符串`);
      if (r.path != null && typeof r.path !== 'string') errors.push(`routes[${i}].path 必须是字符串`);
      if (!r.path && !r.prefix) errors.push(`routes[${i}] 需要 path 或 prefix`);
    });
  }

  for (const key of ['wsTypes', 'handleRaw', 'handleUpgrade']) {
    const v = m[key];
    if (v == null) continue;
    if (key === 'wsTypes') {
      if (typeof v !== 'object') errors.push('wsTypes 必须是对象');
      else for (const [t, fn] of Object.entries(v)) if (typeof fn !== 'function') errors.push(`wsTypes["${t}"] 必须是函数`);
    } else if (typeof v !== 'function') errors.push(`${key} 必须是函数`);
  }

  return { ok: errors.length === 0, errors, manifest: errors.length ? null : { ...m, name, version: m.version || '0.0.0', desc: m.desc || '' } };
}

// 插件作者在 index.js 里用它包一层：校验不通过就抛，加载器会记下原因并跳过
function definePlugin(m) {
  const v = validateManifest(m, m && m.name);
  if (!v.ok) throw new PluginError('validate', (m && m.name) || '?', v.errors.join('；'));
  return v.manifest;
}

function loggerFor(name) {
  const p = `[plugin:${name}]`;
  return {
    info: (...a) => console.log(p, ...a),
    warn: (...a) => console.warn(p, ...a),
    error: (...a) => console.error(p, ...a),
  };
}

// 路由快捷写法：route('GET', '/api/x/:id', handler)
function route(method, p, handler, opts = {}) {
  return { method, path: p, handler, ...opts };
}

// 用户插件目录里放一个 node_modules/nova-plugin-sdk 垫片，
// 这样插件写 require('nova-plugin-sdk')，不用去猜 ../../src 有几层。
function ensureSdkShim(config) {
  if (!config || !config.dataDir) return null;
  const nm = path.join(config.dataDir, 'plugins', 'node_modules', 'nova-plugin-sdk');
  const entry = path.join(nm, 'index.js');
  const want = `module.exports = require(${JSON.stringify(path.join(__dirname, 'plugin-sdk.js'))});\n`;
  try {
    fs.mkdirSync(nm, { recursive: true });
    if (!fs.existsSync(entry) || fs.readFileSync(entry, 'utf8') !== want) fs.writeFileSync(entry, want);
    const pkg = path.join(nm, 'package.json');
    if (!fs.existsSync(pkg)) fs.writeFileSync(pkg, JSON.stringify({ name: 'nova-plugin-sdk', version: '1.0.0', main: 'index.js' }, null, 2) + '\n');
    return entry;
  } catch { return null; }
}

// 生成一个能直接跑的插件骨架（默认写用户目录）
function scaffold(name, { config, dir, overwrite = false } = {}) {
  if (!isPluginName(name)) throw new PluginError('manifest', String(name), `name 不合法（要求 ${NAME_RE}）`);
  const root = dir || (config && config.dataDir ? path.join(config.dataDir, 'plugins') : null);
  if (!root) throw new PluginError('manifest', name, '没有可用的插件目录（缺少 config.dataDir）');

  ensureSdkShim(config);
  const target = path.join(root, name);
  const entry = path.join(target, 'index.js');
  if (fs.existsSync(entry) && !overwrite) throw new PluginError('manifest', name, `已存在：${entry}（要覆盖传 overwrite: true）`);

  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'plugin.json'), JSON.stringify({
    name, version: '0.1.0', desc: `${name} 插件`, depends: [], enabledByDefault: true,
  }, null, 2) + '\n');
  fs.writeFileSync(entry, `// ${name} —— 由 scaffold 生成，改完 POST /api/plugins/reload 即可热载
const { definePlugin, route } = require('nova-plugin-sdk');

module.exports = definePlugin({
  name: '${name}',
  version: '0.1.0',
  desc: '${name} 插件',

  init(ctx) {
    const { config, store, broadcast } = ctx;
    let hits = 0;
    return {
      // 有定时器/连接就在这里持有，reload 时会调用 dispose()
      dispose() { /* clearInterval(timer); */ },
      hits: () => hits,
    };
  },

  routes: [
    route('GET', '/api/${name}/ping', async (req, res, { json, plugins }) => {
      json(res, 200, { ok: true, pong: true });
    }),
  ],
});
`);
  fs.writeFileSync(path.join(target, 'README.md'), `# ${name}\n\nNova 插件。\n\n- 清单：\`plugin.json\`\n- 入口：\`index.js\`（\`definePlugin\` 会校验）\n- 热载：\`curl -X POST -H "x-nova-token: $NOVA_TOKEN" $NOVA_SHELL_URL/api/plugins/reload\`\n`);
  return { dir: target, files: ['plugin.json', 'index.js', 'README.md'] };
}

// 从崩溃栈里认出"是不是某个插件干的"。纯函数，方便单测。
function classifyCrash(stack, dirs) {
  const text = String(stack || '');
  for (const dir of dirs || []) {
    const idx = text.indexOf(dir);
    if (idx < 0) continue;
    const rest = text.slice(idx + dir.length).replace(/^[/\\]+/, '');
    const name = rest.split(/[/\\\s:)]/)[0];
    return { dir, name: name || '?' };
  }
  return null;
}

module.exports = {
  NAME_RE, STAGES, PluginError, classifyCrash,
  pluginRoots, isPluginName, validateManifest, definePlugin, loggerFor, route, scaffold, ensureSdkShim,
};
