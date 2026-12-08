// ============================================================
// Nova — 外部依赖配置
//
// 应用中心 / 书架反代 / MCP 不再把地址写死在前端或插件配置里。
// 全部走 data/integrations.json；没配就明确返回 configured:false，
// 界面显示「未配置」并给配置入口，不假装服务存在。
// ============================================================
const fs = require('fs');
const path = require('path');

const DEFS = [
  { id: 'appCenter', name: '应用中心', env: 'NOVA_APP_CENTER_URL', desc: '外部应用列表服务' },
  // 书架地址曾有两套名字：设置页写 NOVA_BOOKSHELF_URL，proxies 插件读
  // NOVA_BOOKSHELF_UPSTREAM。两个都认，避免填了不生效。
  { id: 'bookshelf', name: '书架反代', env: 'NOVA_BOOKSHELF_URL', aliases: ['NOVA_BOOKSHELF_UPSTREAM'], desc: '书架 / 阅读服务反向代理' },
  { id: 'mcp', name: 'MCP 服务', env: 'NOVA_MCP_CONFIG', desc: 'MCP 配置文件路径（留空则读用户目录默认配置）' },
];

module.exports = function createIntegrations({ config }) {
  const file = path.join(config.dataDir, 'integrations.json');

  function defaults() {
    const out = {};
    for (const d of DEFS) {
      // 主名优先，别名兜底（历史遗留的两套变量名）
      const names = [d.env, ...(d.aliases || [])];
      let v = '';
      for (const n of names) { if (process.env[n]) { v = process.env[n]; break; } }
      out[d.id] = v || '';
    }
    return out;
  }

  function read() {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 未配置 */ }
    return { ...defaults(), ...(saved && typeof saved === 'object' ? saved : {}) };
  }

  function save(patch) {
    const cur = read();
    const next = { ...cur, ...(patch || {}) };
    if (!fs.existsSync(config.dataDir)) fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return next;
  }

  function list() {
    const cfg = read();
    return DEFS.map(d => ({
      id: d.id, name: d.name, desc: d.desc,
      value: cfg[d.id] || '',
      configured: !!String(cfg[d.id] || '').trim(),
      fromEnv: [d.env, ...(d.aliases || [])].some(n => !!process.env[n]),
    }));
  }

  async function probe(url) {
    if (!url) return { reachable: false, reason: '未配置' };
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2500);
      const r = await fetch(url, { signal: ctl.signal, method: 'GET' });
      clearTimeout(t);
      return { reachable: r.ok || r.status < 500, status: r.status, reason: 'HTTP ' + r.status };
    } catch (e) {
      return { reachable: false, reason: e.name === 'AbortError' ? '连接超时' : (e.message || '不可达') };
    }
  }

  async function check() {
    const cfg = read();
    const out = [];
    for (const d of DEFS) {
      const v = cfg[d.id] || '';
      if (d.id === 'mcp') {
        const p = v || defaultMcpPaths().find(x => fs.existsSync(x)) || '';
        out.push({ ...d, value: p, configured: !!p && fs.existsSync(p), reachable: !!p && fs.existsSync(p), reason: p && fs.existsSync(p) ? '配置文件存在' : '未配置' });
        continue;
      }
      const r = await probe(v);
      out.push({ ...d, value: v, configured: !!String(v).trim(), ...r });
    }
    return out;
  }

  function defaultMcpPaths() {
    const home = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
    return [path.join(home, '.hermes', 'config.yaml'), path.join(home, '.nova', 'config.yaml')];
  }

  return { read, save, list, check, defaultMcpPaths, file };
};
