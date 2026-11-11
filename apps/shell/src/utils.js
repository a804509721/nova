// ============================================================
// Nova — 通用工具模块
// 纯函数 + 少量 IO 辅助，不持有业务状态，被各服务模块复用
// 依赖注入：factory(config) → utils
// ============================================================
const fs = require('fs');
const path = require('path');

module.exports = function createUtils(config) {
  // 工作区路径安全解析（禁止越界到工作区之外）
  function workspaceResolve(p) {
    const abs = path.resolve(config.defaultProject, String(p || '').replace(/^\/+/, ''));
    if (abs !== config.defaultProject && !abs.startsWith(config.defaultProject + path.sep)) return null;
    return abs;
  }

  // 危险关键词命中检测（正则逐条，忽略大小写）
  function findDanger(text, kws) {
    if (!Array.isArray(kws)) return null;
    for (const k of kws) {
      if (!k) continue;
      try { if (new RegExp(k, 'i').test(text)) return k; } catch {}
    }
    return null;
  }

  // 审批模式归一化：all=全部都要审批 / danger=仅危险操作 / none=默认通过
  // 兼容旧数据（只有 enabled + requireConfirm）
  function approvalMode(cfg) {
    cfg = cfg || {};
    if (cfg.mode === 'all' || cfg.mode === 'danger' || cfg.mode === 'none') return cfg.mode;
    return cfg.enabled ? (cfg.requireConfirm === false ? 'none' : 'danger') : 'none';
  }

  // 读取 JSON 文件，失败返回默认值
  function readJson(file, def) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
  }
  // 写 JSON 文件，失败静默
  function writeJson(file, data) {
    try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch {}
  }

  // shell 单引号包裹（防注入）
  function shellQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'";
  }

  // 读取 HTTP 请求体（JSON）
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let d = '';
      req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
      req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
      req.on('error', reject);
    });
  }

  // 简单的 URL 参数解析
  function qp(url) {
    const out = {};
    const q = url.split('?')[1];
    if (q) new URLSearchParams(q).forEach((v, k) => out[k] = v);
    return out;
  }

  // 统一 JSON 响应
  function json(res, code, obj) {
    // charset 显式声明：浏览器本来就按 UTF-8 解 JSON，但不少 HTTP 客户端
    // （如 PowerShell Invoke-RestMethod）没 charset 就按 Latin-1 猜——中文全变乱码
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  }

  // 安全发送 WS 消息（连接已关则静默）
  function safeSend(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  return { workspaceResolve, findDanger, approvalMode, readJson, writeJson, shellQuote, readBody, qp, json, safeSend };
};