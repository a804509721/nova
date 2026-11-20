// ============================================================
// Nova — MCP 真实客户端
//
// 旧的 /api/mcp 只把 ~/.hermes/config.yaml 里的文本解析出来做「只读展示」，
// 从不连接服务。这里实现最小可用 stdio MCP 客户端：spawn → initialize →
// notifications/initialized → tools/list，并支持按服务启停（状态持久化）。
//
// 协议：JSON-RPC 2.0，stdio 上每行一条 JSON。探测整体超时 20 秒（npx 型服务首次
// 要拉包，不能按冷启动定阈值）后强杀进程，避免未启动的服务把工作台挂住。
// ============================================================
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

module.exports = function createMcpClient({ config, integrations }) {
  const stateFile = path.join(config.dataDir, 'mcp-state.json');

  function readState() {
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; }
  }
  function writeState(s) {
    if (!fs.existsSync(config.dataDir)) fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = stateFile + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8');
    fs.renameSync(tmp, stateFile);
  }
  function setEnabled(name, on) {
    const s = readState();
    s[name] = { enabled: !!on, at: Date.now() };
    writeState(s);
    return { name, enabled: !!on };
  }
  function isEnabled(name) {
    const s = readState();
    return !s[name] || s[name].enabled !== false;
  }

  // 轻量 YAML 行解析：只认 "  name:\n    key: value" 两层结构，与旧实现一致
  function parseServers() {
    const cfg = integrations ? integrations.read() : {};
    const files = cfg.mcp ? [cfg.mcp] : integrations.defaultMcpPaths();
    const out = [];
    for (const file of files) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const lines = text.split(/\r?\n/);
      let i = 0;
      while (i < lines.length && !/^mcp_servers:\s*$/.test(lines[i])) i++;
      if (i >= lines.length) continue;
      i++;
      while (i < lines.length) {
        const line = lines[i];
        if (line && !/^\s/.test(line)) break;
        const nm = line.match(/^ {2}([^\s#][^:]*):\s*$/);
        if (nm) {
          const name = nm[1].trim();
          const c = {};
          i++;
          while (i < lines.length) {
            const l2 = lines[i];
            if (l2 && !/^\s/.test(l2)) break;
            const sub = l2.match(/^ {4}([A-Za-z_]+):\s*(.*)$/);
            if (!sub) { i++; continue; }
            const [, k, v] = sub;
            if (k === 'command' || k === 'url') c[k] = v.replace(/^['"]|['"]$/g, '').trim();
            else if (k === 'args') {
              const inline = v.match(/^\[(.*)\]$/);
              if (inline) c.args = inline[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
              else if (v.trim()) c.args = [v.replace(/^['"]|['"]$/g, '')];
              else {
                c.args = [];
                i++;
                while (i < lines.length) {
                  const li = lines[i].match(/^ {6}-\s*(.+)$/);
                  if (!li) break;
                  c.args.push(li[1].trim().replace(/^['"]|['"]$/g, ''));
                  i++;
                }
                continue;
              }
            } else if (k === 'env' || k === 'cwd') c[k] = v.trim();
            i++;
          }
          out.push({ name, command: c.command || '', url: c.url || '', args: c.args || [], cwd: c.cwd || '', source: file });
          continue;
        }
        i++;
      }
    }
    return out;
  }

  // Nova 自有 MCP 注册表（适配器生成器写入），与 yaml 配置合并生效
  function readExtra() {
    const f = path.join(config.dataDir, 'mcp-extra.json');
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return []; }
  }

  function listServers() {
    const yamlServers = parseServers();
    const names = new Set(yamlServers.map(s => s.name));
    const extra = readExtra()
      .filter(s => s && s.name && s.command && !names.has(s.name))
      .map(s => ({ name: s.name, command: s.command, url: '', args: s.args || [], cwd: '', env: s.env || {}, source: s.source || 'nova-scaffold', desc: s.desc || '' }));
    return yamlServers.concat(extra).map(s => ({
      ...s,
      enabled: isEnabled(s.name),
      transport: s.command ? 'stdio' : s.url ? 'http' : 'none',
    }));
  }

  function probeHttp(url) {
    return new Promise((resolve) => {
      if (!url) return resolve({ ok: false, tools: [], error: '未配置 url' });
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4000);
      fetch(url, { signal: ctl.signal })
        .then(r => { clearTimeout(t); resolve({ ok: r.status < 500, tools: [], error: r.status >= 500 ? 'HTTP ' + r.status : null }); })
        .catch(e => { clearTimeout(t); resolve({ ok: false, tools: [], error: e.message || '不可达' }); });
    });
  }

  function probeStdio(server) {
    return new Promise((resolve) => {
      if (!server.command) return resolve({ ok: false, tools: [], error: '未配置 command' });
      let proc;
      try {
        proc = spawn(server.command, server.args || [], {
          cwd: server.cwd || process.cwd(),
          stdio: ['pipe', 'pipe', 'pipe'],
          // 合并注册表里声明的 env（如 GITHUB_PERSONAL_ACCESS_TOKEN），
          // 否则外壳"试连/试跑"不带 token，内核侧却能连上，表现不一致。
          env: { ...process.env, ...(server.env || {}) },
          shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(server.command),
        });
      } catch (e) { return resolve({ ok: false, tools: [], error: e.message }); }

      let buf = '';
      let stderr = '';
      let done = false;
      const pending = new Map();
      let nextId = 1;

      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { proc.kill(); } catch {}
        resolve(r);
      };
      // 超时给 20s：npx 型服务（如 @playwright/mcp）首次要拉包，6s 会假报失败；
      // 暖机后实测 2~4s，正常情况感觉不到变慢。
      const probeTimeoutMs = Number(process.env.NOVA_MCP_PROBE_TIMEOUT_MS) || 20000;
      const timer = setTimeout(() => finish({ ok: false, tools: [], error: `连接超时（${Math.round(probeTimeoutMs / 1000)}s）` + (stderr ? '：' + stderr.slice(0, 120) : '') }), probeTimeoutMs);

      function send(method, params, expectResponse) {
        const id = nextId++;
        const msg = { jsonrpc: '2.0', method, params: params || {} };
        if (expectResponse) { msg.id = id; pending.set(id, method); }
        try { proc.stdin.write(JSON.stringify(msg) + '\n'); } catch (e) { finish({ ok: false, tools: [], error: e.message }); }
        return id;
      }

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id !== undefined && pending.has(msg.id)) {
            const method = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) { finish({ ok: false, tools: [], error: String(msg.error.message || msg.error) }); return; }
            if (method === 'initialize') {
              send('notifications/initialized', {}, false);
              send('tools/list', {}, true);
            } else if (method === 'tools/list') {
              const tools = (msg.result && msg.result.tools) || [];
              finish({ ok: true, tools: tools.map(t => ({ name: t.name, description: t.description || '' })), error: null });
            }
          }
        }
      });
      proc.stderr.on('data', c => { stderr += String(c).slice(0, 400); });
      proc.on('error', e => finish({ ok: false, tools: [], error: e.message }));
      proc.on('exit', (code) => { if (!done) finish({ ok: false, tools: [], error: '进程退出 code=' + code + (stderr ? '：' + stderr.slice(0, 120) : '') }); });

      send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'nova-workbench', version: '1.0' },
      }, true);
    });
  }

  async function probeAll() {
    const servers = listServers();
    const results = [];
    for (const s of servers) {
      if (!s.enabled) { results.push({ name: s.name, ok: false, disabled: true, tools: [], error: '已停用' }); continue; }
      if (!s.command && !s.url) { results.push({ name: s.name, ok: false, tools: [], error: '未配置 command / url' }); continue; }
      const r = s.transport === 'http' ? await probeHttp(s.url) : await probeStdio(s);
      results.push({ name: s.name, transport: s.transport, source: s.source, ...r });
    }
    return {
      configured: servers.length,
      connected: results.filter(r => r.ok).length,
      toolCount: results.reduce((a, r) => a + (r.tools || []).length, 0),
      servers: results,
    };
  }

  // 试跑单个工具：initialize → notifications/initialized → tools/call。
  // 用完即杀，不做常驻连接——agent 真正调工具走内核侧 MCPClient 常驻连接，
  // 这里只给 MCP 页签一个"配完立刻验证"的手段。
  function callTool(serverName, toolName, args) {
    return new Promise((resolve) => {
      const srv = listServers().find((s) => s.name === serverName);
      if (!srv) return resolve({ ok: false, error: '未找到 MCP 服务：' + serverName });
      if (!srv.enabled) return resolve({ ok: false, error: '该服务已停用' });
      if (!srv.command) return resolve({ ok: false, error: '仅支持 stdio 服务的试跑' });
      let proc;
      try {
        proc = spawn(srv.command, srv.args || [], {
          cwd: srv.cwd || process.cwd(),
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ...(srv.env || {}) },
          shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(srv.command),
        });
      } catch (e) {
        return resolve({ ok: false, error: e.message });
      }
      let buf = '';
      let stderr = '';
      let done = false;
      let nextId = 1;
      const pending = new Map();
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { proc.kill(); } catch {}
        resolve(r);
      };
      // 60s：试跑浏览器类工具时首次起进程 + 导航本身就要几秒，30s 容易误杀
      const callTimeoutMs = Number(process.env.NOVA_MCP_CALL_TIMEOUT_MS) || 60000;
      const timer = setTimeout(
        () => finish({ ok: false, error: `调用超时（${Math.round(callTimeoutMs / 1000)}s）` + (stderr ? '：' + stderr.slice(0, 160) : '') }),
        callTimeoutMs
      );
      function send(method, params, expectResponse) {
        const id = nextId++;
        const msg = { jsonrpc: '2.0', method, params: params || {} };
        if (expectResponse) { msg.id = id; pending.set(id, method); }
        try { proc.stdin.write(JSON.stringify(msg) + '\n'); } catch (e) { finish({ ok: false, error: e.message }); }
        return id;
      }
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === undefined || !pending.has(msg.id)) continue;
          const method = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) { finish({ ok: false, error: String(msg.error.message || msg.error) }); return; }
          if (method === 'initialize') {
            send('notifications/initialized', {}, false);
            send('tools/call', { name: toolName, arguments: args || {} }, true);
          } else if (method === 'tools/call') {
            finish({ ok: true, result: msg.result });
          }
        }
      });
      proc.stderr.on('data', (c) => { stderr += String(c).slice(0, 400); });
      proc.on('error', (e) => finish({ ok: false, error: e.message }));
      proc.on('exit', (code) => {
        if (!done) finish({ ok: false, error: '进程退出 code=' + code + (stderr ? '：' + stderr.slice(0, 160) : '') });
      });
      send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'nova-workbench', version: '1.0' },
      }, true);
    });
  }

  return { parseServers, listServers, probeAll, callTool, setEnabled, isEnabled, stateFile };
};
