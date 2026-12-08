// ============================================================
// 插件：proxies — 配置驱动的外挂服务反代
//
// 把若干上游服务（小说工作台/书架/dsh…）反代进 nova，一个配置文件管全部：
//   plugins/proxies/config.json 每项：
//     name        显示名（错误提示用）
//     prefix      本地拦截前缀，如 /novel
//     mount       转发到上游时的路径前缀（默认同 prefix）
//     upstream    host:port
//     apiMatch    ["/api/<x>" 命中前缀也转到本上游]（novel 用：前端按根路径调 API）
//     rewriteHtml true 时对 text/html 响应做绝对路径改写（SPA iframe 内嵌防白屏）
//     proxyWs     true 时把 wsPaths 命中的 WS 升级请求透明转发上游
//     apiFallback true 时接管"未被任何路由命中的 /api/*"兜底转发（dsh 用）
//     errorText   上游不可达时的提示
//
// 分发时机：
//   handleRaw —— 早期分发（先于核心 API，与原核心内实现位置等价）
//   apiFallback 路由 —— priority 999 兜底（晚于一切核心/插件路由）
// ============================================================
const http = require('http');
const fs = require('fs');
const path = require('path');

function loadEntries() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch (e) {
    console.log('[proxies] config.json 读取失败:', e.message);
    return [];
  }
}

// 清理响应头：过滤 null/undefined 值，防止 writeHead 抛 ERR_HTTP_INVALID_HEADER_VALUE 把主进程带崩
function cleanHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const k of Object.keys(headers)) { const v = headers[k]; if (v !== undefined && v !== null) out[k] = v; }
  return out;
}

// 用户可能填 "http://127.0.0.1:53890/" 或 "127.0.0.1:53890"，proxyTo 只吃 host:port。
function normalizeUpstream(v) {
  return String(v || '').trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

// 读设置页存的 data/integrations.json（与 src/integrations.js 同一份文件）。
function readIntegration(ctx, id) {
  if (!id) return '';
  try {
    const dir = ctx && ctx.config && ctx.config.dataDir;
    if (!dir) return '';
    const file = path.join(dir, 'integrations.json');
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    return String((obj && obj[id]) || '').trim();
  } catch {
    return ''; // 没配过 / 文件坏了都当没配
  }
}

module.exports = {
  name: 'proxies',
  version: '1.0.0',
  desc: '外挂服务反代（小说工作台/书架/dsh，配置驱动）',

  init(ctx) {
    // upstream 支持 ${ENV_VAR} 占位；未配置就跳过该反代，不假装服务存在。
    //
    // 但只读环境变量会让「设置 / 集成」里填的地址失效：设置页把书架地址写进
    // data/integrations.json（字段 id=bookshelf），代理却只认 process.env，
    // 于是用户在界面填完、点保存、刷新 —— 书架还是 404，报错还让去配环境变量。
    // 所以这里两级回退：环境变量 → integrations.json（按 config.json 里的
    // integration 字段对应）。
    let entries = loadEntries().filter(e => {
      const m = String(e.upstream || '').match(/^\$\{([A-Z0-9_]+)\}$/);
      if (!m) return true;

      let v = process.env[m[1]];
      let src = `环境变量 ${m[1]}`;
      if (!v && e.integration) {
        v = readIntegration(ctx, e.integration);
        src = `设置页 integrations.json:${e.integration}`;
      }
      if (!v) {
        console.log(`[proxies] ${e.name} 未配置 ${m[1]}（设置页也未填 ${e.integration || '—'}），已跳过`);
        return false;
      }
      e.upstream = normalizeUpstream(v);
      console.log(`[proxies] ${e.name} 上游 ${e.upstream}（来自${src}）`);
      return true;
    });
    module.exports._entries = entries; // handleRaw / handleUpgrade / 兜底路由共用
    console.log(`[proxies] 已加载 ${entries.length} 个反代: ${entries.map(e => e.prefix).join(' ')}`);

    // 发起上游转发。targetPath 为转发到上游的完整路径（含 query 之外的部分）
    function proxyTo(entry, req, res, targetPath) {
      const qi = req.url.indexOf('?');
      const qs = qi >= 0 ? req.url.slice(qi + 1) : '';
      const up = entry.upstream.split(':');
      const target = {
        host: up[0], port: +up[1] || 80,
        path: targetPath + (qs ? '?' + qs : ''),
        method: req.method,
        headers: { ...req.headers, host: up[0] + ':' + up[1], connection: 'close' },
      };
      const proxy = http.request(target, (pres) => {
        const ct = String(pres.headers['content-type'] || '');
        if (entry.rewriteHtml && ct.includes('text/html')) {
          // SPA 绝对根路径资源在 iframe 内会打到 nova 根路径 → 404 白屏。
          // 对 HTML 文档改写：给 /(assets|plugins|...) 加上本地 prefix，让子资源走回反代。
          let buf = '';
          pres.on('data', c => buf += c);
          pres.on('end', () => {
            const newBody = buf.replace(/(["'`=\s])(\/(?:assets|plugins|manifest\.webmanifest|favicon\.svg)\b)/g, '$1' + entry.prefix + '$2');
            const headers = { ...pres.headers };
            headers['content-length'] = Buffer.byteLength(newBody); // 显式重算（不能 delete，会报 ERR_HTTP_INVALID_HEADER_VALUE）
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
      proxy.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(entry.errorText || (entry.name + ' 服务未启动'));
      });
      req.pipe(proxy);
    }

    const api = {
      list: () => entries.map(e => ({ name: e.name, prefix: e.prefix, upstream: e.upstream })),
      proxyTo,
    };
    module.exports._api = api; // handleRaw / 兜底路由通过它调 proxyTo
    return api;
  },
  handleRaw(req, res, { urlPath }) {
    const api = module.exports._api;
    if (!api) return false;
    for (const entry of module.exports._entries || []) {
      const targetPath = matchPrefixLocal(entry, urlPath);
      if (targetPath !== null) { api.proxyTo(entry, req, res, targetPath); return true; }
      if (entry.apiMatch && urlPath.startsWith('/api/')) {
        const rest = urlPath.slice('/api/'.length);
        if (entry.apiMatch.some(p => rest === p || rest.startsWith(p + '/'))) {
          api.proxyTo(entry, req, res, urlPath);
          return true;
        }
      }
    }
    return false;
  },
  // WS 升级透明转发（dsh 实时连接 /api/events.*）
  handleUpgrade(req, socket, head, pathname) {
    for (const entry of module.exports._entries || []) {
      if (!entry.proxyWs || !Array.isArray(entry.wsPaths)) continue;
      if (!entry.wsPaths.some(p => pathname.startsWith(p))) continue;
      const up = entry.upstream.split(':');
      try {
        const p = http.request({
          host: up[0], port: +up[1] || 80, path: req.url, method: 'GET',
          headers: { ...req.headers, host: entry.upstream, connection: 'Upgrade', upgrade: 'websocket' },
        });
        p.on('upgrade', (res, upstream) => {
          let hdr = '';
          if (Array.isArray(res.rawHeaders)) {
            for (let i = 0; i < res.rawHeaders.length; i += 2) hdr += res.rawHeaders[i] + ': ' + res.rawHeaders[i + 1] + '\r\n';
          }
          socket.write('HTTP/1.1 101 Switching Protocols\r\n' + hdr + '\r\n');
          if (head && head.length) upstream.write(head);
          socket.on('data', d => { try { upstream.write(d); } catch {} });
          upstream.on('data', d => { try { socket.write(d); } catch {} });
          socket.on('close', () => { try { upstream.destroy(); } catch {} });
          upstream.on('close', () => { try { socket.destroy(); } catch {} });
        });
        p.on('error', () => { try { socket.destroy(); } catch {} });
        p.end();
      } catch (e) { try { socket.destroy(); } catch {} }
      return true;
    }
    return false;
  },

  // dsh API 兜底：未被任何核心/插件路由命中的 /api/* 转给上游（priority 最大，最后命中）
  routes: [
    {
      method: '*', prefix: '/api/', priority: 999,
      handler(req, res, kit) {
        const entry = (module.exports._entries || []).find(e => e.apiFallback);
        if (!entry) return false;
        module.exports._api.proxyTo(entry, req, res, kit.urlPath);
        return true;
      },
    },
  ],
};

// —— 内部共享 ——
function matchPrefixLocal(entry, urlPath) {
  if (urlPath !== entry.prefix && !urlPath.startsWith(entry.prefix)) return null;
  let rest = urlPath.slice(entry.prefix.length);
  if (rest && !rest.startsWith('/')) rest = '/' + rest;
  return (entry.mount || entry.prefix) + (rest === '' ? '/' : rest);
}
