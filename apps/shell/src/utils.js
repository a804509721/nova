// ============================================================
// Nova — 通用工具模块
// 纯函数 + 少量 IO 辅助，不持有业务状态，被各服务模块复用
// 依赖注入：factory(config) → utils
// ============================================================
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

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
  // 仅适用于 POSIX shell；Windows 的 cmd.exe 不认单引号，那边请走 buildSpawn()
  function shellQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'";
  }

  // ============================================================
  // 跨平台子进程启动
  // 旧代码一律 spawn('/bin/sh', ['-c', cmdline])：Windows 上 /bin/sh 根本不存在，
  // 而 spawn 不像 shell 那样查 PATH，于是必然 ENOENT —— codex / hermes 两条通道
  // 在 Windows 上从来没通过，只有 stdio 直连的 nova-kernel 能跑。
  // 现在改为「直接 exec 可执行文件 + argv 数组」：
  //   - 参数逐个传递，不拼命令行字符串，天然免引号/注入问题
  //   - 只有 .cmd/.bat（npm 全局装的 CLI 都是这种）在 Windows 上必须过 cmd.exe
  // ============================================================

  // Windows 参数引用：按 MSVCRT 解析规则加引号（含空格/特殊字符时）
  function winQuoteArg(a) {
    const s = String(a);
    if (!s) return '""';
    if (!/[\s"&|<>^()]/.test(s)) return s;
    let out = '"', bs = 0;
    for (const ch of s) {
      if (ch === '\\') { bs++; continue; }
      if (ch === '"') { out += '\\'.repeat(bs * 2 + 1) + '"'; bs = 0; continue; }
      out += '\\'.repeat(bs) + ch; bs = 0;
    }
    return out + '\\'.repeat(bs * 2) + '"';
  }

  // 返回 { cmd, argv, verbatim }，交给 spawnExec 用
  function buildSpawn(bin, args) {
    const argv = (args || []).map(String);
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const inner = [winQuoteArg(bin), ...argv.map(winQuoteArg)].join(' ');
      // verbatim: Node 不再自行转义；/d 跳过 AutoRun，/s+/c 原样执行后面的命令串
      return { cmd: comspec, argv: ['/d', '/s', '/c', inner], verbatim: true };
    }
    return { cmd: bin, argv, verbatim: false };
  }

  // 启动子进程；opts 与 child_process.spawn 一致（cwd/env/stdio 等）
  function spawnExec(bin, args, opts = {}) {
    const b = buildSpawn(bin, args);
    return spawn(b.cmd, b.argv, { ...opts, windowsVerbatimArguments: b.verbatim });
  }

  // 判断一段输出是不是"这个命令根本不存在"的 shell 报错
  // 为什么要专门判：Windows cmd 找不到命令时退出码 1 + stderr 一句人话，
  // 而 probeBin 原本"有输出就算存在"的宽容逻辑会把它当成可用。
  // cmd 的中文报错是 GBK 字节被当 utf8 解，汉字全变 U+FFFD，
  // 所以除了明文匹配，还要容忍"命令名被引号包住 + 一串乱码"这种形态。
  const NOT_FOUND_RE = /(not recognized as an internal or external command|不是内部或外部命令|command not found|no such file or directory)/i;
  function looksLikeCommandNotFound(bin, errText) {
    const t = String(errText || '').trim();
    if (!t) return false;
    if (NOT_FOUND_RE.test(t)) return true;
    const base = String(bin).split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
    return /^['"`\u2018\u2019]/.test(t) && t.includes(base) && /\uFFFD{2,}/.test(t);
  }

  // 探测一个可执行文件能不能真的跑起来（--version 握手，带超时）
  // 用途：路由前确认 agent 可用，避免把任务派给没装的 hermes 后只看到 ENOENT
  function probeBin(bin, args = ['--version'], timeoutMs = 8000) {
    return new Promise(resolve => {
      let done = false;
      const finish = ok => { if (!done) { done = true; resolve(ok); } };
      let proc;
      try { proc = spawnExec(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
      catch (e) { return resolve({ ok: false, reason: e.message }); }
      const timer = setTimeout(() => { try { proc.kill(); } catch {} finish({ ok: false, reason: '探测超时' }); }, timeoutMs);
      let out = '', err = '';
      proc.stdout.on('data', c => { out += c.toString(); });
      proc.stderr.on('data', c => { err += c.toString(); });
      proc.on('error', e => { clearTimeout(timer); finish({ ok: false, reason: e.code === 'ENOENT' ? '未安装或不在 PATH' : e.message }); });
      proc.on('close', code => {
        clearTimeout(timer);
        // 先排除"命令不存在"，再看退出码：
        // 有些 CLI 用非 0 退出码表示"参数不认识"，只要握手有输出就算存在
        const text = (out + err).trim();
        if (looksLikeCommandNotFound(bin, err || out)) {
          return finish({ ok: false, reason: '未安装或不在 PATH' });
        }
        finish(code === 0 || text.length > 0 ? { ok: true, version: text.split('\n')[0].slice(0, 80) } : { ok: false, reason: `退出码 ${code}` });
      });
    });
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
    // no-store：接口数据都是实时的，浏览器启发式缓存会把「设备已吊销」「会话已删」
    // 这类结果缓存住，导致前端拿着旧响应做出错误判断（手机配对吊销后仍显示可进入）。
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(obj));
  }

  // 安全发送 WS 消息（连接已关则静默）
  function safeSend(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  return { workspaceResolve, findDanger, approvalMode, readJson, writeJson, shellQuote, buildSpawn, spawnExec, probeBin, readBody, qp, json, safeSend };
};