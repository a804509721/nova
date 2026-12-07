// ============================================================
// Nova — 内核执行器适配器
//
// 把内核（kernel/，Python）当作一个执行器：spawn `nova-acp`
// 子进程，走 JSON-RPC 2.0 over stdio。协议见仓库根 protocol/。
//
//   外壳 agent-service ──spawn──► nova-acp（常驻，按 工作区+模型 复用）
//        ▲                              │
//        └────── chat/streamChunk ──────┘
//                chat/toolCall
//                chat/toolResult
//                chat/streamDone
//
// 为什么走进程边界而不是把 Python 代码翻成 JS：
//   1. 内核的 agent_loop、工具层、code_agent 验证闭环是几万行 Python，
//      翻译等于重写，且永远追不上上游改动。
//   2. 进程边界让执行器可以跑在远程节点上（配 agent-node 即可），不用改内核。
//   3. 崩了只死一个执行器，不会拖垮外壳主进程。
//
// 安全：chat/stream 带 autoApprove=false + denyPatterns，危险命令由
// 内核侧审批回调直接拒绝（模型会收到 "User denied this action."），
// 不会真的执行。
// ============================================================
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { explainSpawnError } = require('./spawn-error');

// ---- JSON-RPC over stdio 的极简客户端 ----
class AcpClient {
  constructor({ bin, args, cwd, env }) {
    this.bin = bin;
    this.args = args || [];
    this.cwd = cwd;
    this.alive = true;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.buffer = '';
    this.stderrTail = '';
    this.inited = null;
    this.seq = 0;
    // 空闲回收用：最后一次收到内核消息的时间。真正判断"这个进程还有用没"
    // 看的是活性（有流量），不是"被 spawn 了多久"。
    this.lastUsed = Date.now();
    this.createdAt = Date.now();

    // spawn 可能同步抛（EPERM/ENOENT），翻成人话再往上抛——
    // 调用方（agent-service 的 dispatchRun try）负责把这一次 run 收尾，不伤服务。
    try {
      this.proc = spawn(bin, args || [], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // Windows 上实测：外壳进程内 spawn 子进程偶发 code=5（ACCESS_DENIED，
        // stderr 全空，连 print 都没输出），而同一时刻 spawnSync 完全正常。
        // 这是子进程继承了外壳所在的 Job Object、被限制创建进程的典型现象。
        // detached 让子进程不再被这个 Job 约束（不分配到新控制台，windowsHide 照旧）。
        detached: process.platform === 'win32',
      });
    } catch (e) {
      this.alive = false;
      throw new Error(explainSpawnError('nova-acp', e));
    }

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this._onData(chunk));

    // server→client 的请求（如交互审批 chat/approvalRequest）
    this.onServerRequest = null;

    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });

    this.proc.on('error', (err) => {
      this.alive = false;
      this._failAll(explainSpawnError('nova-acp', err));
      // 进程起不来同样要收尾名下的 run，否则会话永远"运行中"
      if (typeof this.onExit === 'function') { try { this.onExit(err); } catch {} }
    });

    this.proc.on('exit', (code, signal) => {
      this.alive = false;
      const reason = this.stderrTail.trim().split('\n').slice(-3).join(' | ') || `exit ${code}${signal ? ' ' + signal : ''}`;
      this._failAll('nova-acp 已退出: ' + reason);
      // 崩溃现场必须留档。之前这里什么都不写：用户只看到「内核进程意外退出」，
      // stderr 是空的、进程也没了，连是"被系统拒绝创建"还是"内核自己 import 崩了"
      // 都分不出来，只能靠猜。非 0 退出（含被杀的 signal）都落一行。
      if (code !== 0) {
        try {
          const fs = require('fs');
          const path = require('path');
          const dir = process.env.APPDATA
            ? path.join(process.env.APPDATA, 'nova-desktop')
            : require('os').tmpdir();
          fs.mkdirSync(dir, { recursive: true });
          fs.appendFileSync(path.join(dir, 'kernel-exit.log'),
            new Date().toISOString()
            + ' code=' + code + ' sig=' + (signal || '-')
            + ' bin=' + this.bin + ' args=' + JSON.stringify(this.args || [])
            + ' cwd=' + this.cwd
            + ' stderr=' + JSON.stringify(this.stderrTail.slice(-1200)) + '\n');
        } catch {}
      }
      // 已在跑的 stream 不会因为 pending 请求被拒而收尾（它的 chat/stream 早就返回了），
      // 必须显式把 activeRuns 里的 run 全部 cancelled，否则前端一直显示运行中。
      if (typeof this.onExit === 'function') { try { this.onExit(new Error(reason)); } catch {} }
    });
  }

  _failAll(reason) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      try { reject(new Error(reason)); } catch {}
    }
    this.pending.clear();
  }

  _onData(chunk) {
    this.lastUsed = Date.now();
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      } else if (msg.id != null && msg.method && this.onServerRequest) {
        // server 发起的请求（有 method 有 id）：回调拿结果后回写响应
        Promise.resolve(this.onServerRequest(msg))
          .then((result) => this.respond(msg.id, result))
          .catch((err) => this.respond(msg.id, null, { code: -32603, message: String((err && err.message) || err) }));
      } else if (msg.method) {
        for (const fn of this.listeners) {
          try { fn(msg); } catch {}
        }
      }
    }
  }

  // 回写 server→client 请求的响应
  respond(id, result, error) {
    const payload = { jsonrpc: '2.0', id };
    if (error) payload.error = error;
    else payload.result = result === undefined ? {} : result;
    try { this.proc.stdin.write(JSON.stringify(payload) + '\n'); } catch {}
  }

  request(method, params, timeoutMs = 30000) {
    if (!this.alive) return Promise.reject(new Error('nova-acp 未运行'));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`nova-kernel ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(payload);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  onNotification(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  kill() {
    this.alive = false;
    // 只 kill 父进程会留下孤儿：内核再 spawn 的 shell 命令（python 跑 pytest、
    // npm 起服务）都挂在它下面，父进程一死它们继续占端口、占 CPU，越积越多。
    // Windows 上必须整棵树一起杀。
    const pid = this.proc && this.proc.pid;
    if (pid && process.platform === 'win32') {
      try {
        const { execFile } = require('child_process');
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {});
      } catch {}
    }
    try { this.proc.kill(); } catch {}
  }
}

module.exports = function createNovaKernelAdapter({ config, utils, getApprovals, storeV2, emitEvent }) {
  const dangerKeywords = (config.dangerousKeywords || []).filter(Boolean);
  const clients = new Map();       // workspace::model -> AcpClient
  const sessions = new Map();      // convId -> nova-kernel sessionId
  const cancels = new Map();       // convId -> () => void
  const asksByStream = new Map();  // streamId -> ask(params)->Promise<bool>（内核交互审批回调）
  const inputsByStream = new Map(); // streamId -> (params)->Promise<string|null>（ask_user 阻塞提问回调）
  const toolStarts = new Map();    // toolCall id -> 起始时间，用于真实耗时
  const toolArgsById = new Map();  // toolCall id -> 入参摘要（结果回来时随卡片更新，历史回放才有参数）
  const E = (type, convId, data) => { try { if (typeof emitEvent === 'function') emitEvent(type, convId, data); } catch {} };

  // 审批模式：mode 优先；旧数据兼容 enabled+requireConfirm
  function approvalMode() {
    let cfg = {};
    try { cfg = (typeof getApprovals === 'function' && getApprovals()) || {}; } catch {}
    let mode = cfg.mode;
    if (!mode) mode = cfg.enabled ? (cfg.requireConfirm === false ? 'none' : 'danger') : 'none';
    const keywords = (cfg.dangerousKeywords && cfg.dangerousKeywords.length ? cfg.dangerousKeywords : dangerKeywords);
    return { mode, keywords };
  }

  function binPath() {
    if (process.env.NOVA_ACP_BIN) return process.env.NOVA_ACP_BIN;
    if (config.novaKernelBin) return config.novaKernelBin;
    return process.platform === 'win32' ? 'nova-acp.exe' : 'nova-acp';
  }

  // 执行器启动参数。默认空（nova-acp 是自带入口的可执行文件）；
  // 允许 `node stub.js` / `python -m nova_kernel.acp` 这类非自执行入口，
  // 测试和远程节点部署都靠它把入口换掉。
  function binArgs() {
    const raw = process.env.NOVA_ACP_ARGS || config.novaAcpArgs || '';
    if (Array.isArray(raw)) return raw.slice();
    const s = String(raw).trim();
    return s ? s.split(/\s+/) : [];
  }

  // 只把内核真正需要的环境变量传下去。旧实现 {...process.env} 会把宿主机上
  // 所有密钥（含模型 API key）继承给内核、再继承给它 spawn 的任意 shell 命令。
  //
  // ⚠ 白名单少一个键就是一条"命令找不到"的坑：
  //   缺 PATHEXT → PowerShell 解析不了 `node` / `npm` / `git` 这些不带扩展名的命令，
  //   报"无法将 node 项识别为 cmdlet"，agent 想跑测试都跑不了（实测踩过）。
  // Windows 下 ProgramFiles/SystemDrive/APPDATA 这类也别省，很多工具链靠它们定位。
  const KERNEL_ENV_KEYS = [
    'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec',
    'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
    'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
    'CommonProgramFiles', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
    'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'OS',
    'LANG', 'LC_ALL', 'PYTHONPATH', 'VIRTUAL_ENV', 'CONDA_PREFIX',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'no_proxy',
    'DEVAGENT_HOME', 'NOVA_POST_EDIT', 'NOVA_WORKSPACE',
    'NOVA_ALLOW_OUTSIDE_WORKSPACE', 'NOVA_LOAD_ENV_FILE',
  ];

  function buildEnv(mc, workspace) {
    const env = {};
    for (const k of KERNEL_ENV_KEYS) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    if (mc && mc.apiKey) env.OPENAI_API_KEY = mc.apiKey;
    if (mc && mc.baseUrl) env.OPENAI_BASE_URL = mc.baseUrl;
    // 内核 chat_search 工具靠它定位外壳的会话历史（data/conversations.json）
    try { env.NOVA_DATA_DIR = config.dataDir; } catch {}
    // MCP 注册表下发给内核：此前 mcp-extra.json 只有外壳读（MCP 页签展示/试连），
    // 内核读不到，配置的 MCP 工具永远进不了 agent 的工具表。下发路径后内核在
    // Settings.load 里合并（优先级最高），启动时连上并注册工具。
    try { env.NOVA_MCP_EXTRA_FILE = path.join(config.dataDir, 'mcp-extra.json'); } catch {}
    if (mc && mc.model) env.OPENAI_MODEL = mc.model;
    // 内核的上下文预算按这个值算压缩阈值。不下发就会退回写死的 128000 ——
    // 挂 16K 的本地模型时永远不压缩，超窗被服务端静默截断。
    if (mc && mc.contextWindow) env.NOVA_CONTEXT_WINDOW = String(mc.contextWindow);
    // 内核文件工具的工作区边界以这个为准（不依赖 cwd）
    if (workspace) env.NOVA_WORKSPACE = workspace;
    // 内核的「全局目录」是 ~/.nova（配置 / 会话库 / 规则 / 技能 / 成本库全在里面）。
    // 在受限环境里用户主目录可能不可写 —— 实测启动第一步就崩：
    //   nova-kernel initialize 失败: [WinError 5] 拒绝访问。: 'C:\Users\xxx\.nova'
    // 与其让用户去改系统权限，不如把「家」搬到我们确保可写的地方：<dataDir>/kernel-home。
    // 副作用是内核状态跟着数据目录走，备份/迁移反而更干净。
    // 想还原成真实用户主目录：NOVA_KERNEL_REAL_HOME=1。
    if (process.env.NOVA_KERNEL_REAL_HOME !== '1') {
      try {
        const khome = path.join(config.dataDir, 'kernel-home');
        fs.mkdirSync(khome, { recursive: true });
        const root = path.parse(khome).root; // Windows: 'C:\'，POSIX: '/'
        env.HOME = khome;
        env.USERPROFILE = khome;             // Python 的 ntpath.expanduser 优先读这个
        env.HOMEDRIVE = root.replace(/[\\/]+$/, ''); // 'C:'
        env.HOMEPATH = khome.slice(root.length - 1); // '\...\kernel-home'
      } catch {}
    }
    // 告诉内核壳的重启端点在哪（提示词教它用这个，而不是 taskkill）
    env.NOVA_SHELL_URL = 'http://127.0.0.1:' + (config.listenPort || 53888);
    // 内核交付产物时要给用户一个能点开的地址。主令牌不该进内核（一旦被写进对话就是
    // 泄露），换成只能签发预览链接的钥匙，见 config.agentKey / /api/files/link。
    if (config.agentKey) env.NOVA_AGENT_KEY = config.agentKey;
    // 本机代理会挂死 LLM 流式请求和 npm/pip 等外部网络，模型端点必须直连
    const noProxy = 'api.deepseek.com,ark.cn-beijing.volces.com,.volces.com,127.0.0.1,localhost';
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
    // Windows 下 Python 子进程默认按 GBK 编码，中文输出会乱码
    env.PYTHONIOENCODING = 'utf-8';
    env.PYTHONUTF8 = '1';
    // Playwright 浏览器装在真实 ~/.cache/ms-playwright，而上面的 HOME 被搬到了
    // data/kernel-home —— 不透传这个变量，内核里的 playwright 就去错误目录找浏览器，
    // browser open 必然报 "Executable doesn't exist"。本机没配就跳过，行为不变。
    if (process.env.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH;
    return env;
  }

  // 池的键：workspace + 模型三要素。改 models.json 的 contextWindow 后要换新内核
  // 进程，否则旧进程还拿着旧预算。抽成函数是为了"删掉某一条"时不会漏字段。
  function keyOf(workspace, mc) {
    return `${workspace}::${(mc && mc.model) || 'auto'}::${(mc && mc.baseUrl) || ''}::${(mc && mc.contextWindow) || ''}`;
  }

  function getClient(workspace, mc) {
    // 上下文窗口也进键：改 models.json 的 contextWindow 后要换新内核进程，
    // 否则旧进程还拿着旧预算，改了等于没改。
    const key = keyOf(workspace, mc);
    let client = clients.get(key);
    if (client && client.alive) { client.lastUsed = Date.now(); return client; }
    if (client) clients.delete(key);
    // 内核以工作区为 cwd 启动，目录不存在会直接 ENOENT
    try { fs.mkdirSync(workspace, { recursive: true }); } catch {}
    client = new AcpClient({ bin: binPath(), args: binArgs(), cwd: workspace, env: buildEnv(mc, workspace) });
    // 内核进程退出（崩溃/被杀/冻结后被看门狗清理）时，收尾它名下所有活跃 run，
    // 否则前端会话永远显示"运行中"
    client.onExit = () => {
      if (clients.get(key) === client) clients.delete(key);
      if (client.activeRuns) {
        for (const h of client.activeRuns) { try { h.cancel('✗ 内核进程意外退出，任务中断', { stopped: false }); } catch {} }
        client.activeRuns.clear();
      }
    };
    // 内核交互审批：chat/approvalRequest → 按 streamId 找到发起 run 的 ask 回调
    client.onServerRequest = (msg) => {
      if (msg.method === 'chat/userInputRequest') {
        // ask_user 阻塞提问：按 streamId 找到本 run 的提问回调，等待用户文本回答
        const h = inputsByStream.get((msg.params || {}).streamId);
        if (!h) return Promise.resolve({ answer: null });
        return Promise.resolve(h(msg.params || {}))
          .then((answer) => ({ answer: answer == null ? null : String(answer) }))
          .catch(() => ({ answer: null }));
      }
      if (msg.method !== 'chat/approvalRequest') {
        return Promise.resolve().then(() => { throw new Error('method not found: ' + msg.method); });
      }
      const ask = asksByStream.get((msg.params || {}).streamId);
      if (!ask) return Promise.resolve({ approved: false });
      return Promise.resolve(ask(msg.params || {})).then((allow) => ({ approved: !!allow }));
    };
    clients.set(key, client);
    return client;
  }

  async function ensureInit(client) {
    if (!client.inited) {
      // interactive:true 声明外壳支持双向 RPC（内核交互审批弹窗）
      client.inited = client.request('initialize', { interactive: true }, 60000);
      client.inited.catch(() => { client.inited = null; });
    }
    const res = await client.inited;
    if (res && res.error) {
      client.inited = null;
      throw new Error('nova-kernel initialize 失败: ' + (res.error.message || JSON.stringify(res.error)));
    }
    return res;
  }

  function preview(value, max = 240) {
    let text;
    if (typeof value === 'string') text = value;
    else {
      try { text = JSON.stringify(value); } catch { text = String(value); }
    }
    text = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) + '…' : text;
  }

  // Nova dispatchRun 的统一签名：
  // run(modelCfg, prompt, onDelta, onTool, onToolCall, onDone, convId, dangerHandler, workspace, askUserHandler)
  // images: base64 字符串数组或 http URL，透传给内核组装成多模态 user 消息
  function run(mc, prompt, onDelta, onTool, onToolCall, onDone, convId, dangerHandler, workspace, askUserHandler, onThinking, images, toolMask, taskAnchor, sourceTurn) {
    const started = Date.now();
    const elapsed = () => ((Date.now() - started) / 1000).toFixed(1);
    const cwd = workspace || process.cwd();
    let finished = false;
    let off = () => {};

    const finish = (code, note, extra) => {
      if (finished) return;
      finished = true;
      try { off(); } catch {}
      if (handle.streamId) { asksByStream.delete(handle.streamId); inputsByStream.delete(handle.streamId); }
      cancels.delete(convId);
      if (note) { try { onTool(note); } catch {} }
      try { onDone(code, elapsed(), extra); } catch {}
    };

    const handle = {
      cancel: (reason, opts) => {
        if (finished) return;
        const c = handle._client;
        // 通知内核取消对应的 stream，否则 Python 侧仍会跑完并继续写工具/流事件
        if (handle.streamId && c && c.alive) {
          // 取消是协议级 task.cancel()：内核若正卡在同步工具里（长命令、大文件 IO），
          // CancelledError 落不下去，请求会超时或回 cancelled:false。
          // 这时这个进程已经不可信了（下一条 run 会和它串台），
          // 但只有它名下没有别的 run 才杀 —— 否则会误伤别人正在跑的任务。
          const otherRuns = c.activeRuns ? [...c.activeRuns].filter((h) => h !== handle).length : 0;
          const onUntrusted = (why) => {
            console.log(`[kernel] 取消未被内核确认（${why}），进程不可信`);
            if (otherRuns > 0 || !c.alive) return; // 还有人用，先不动
            try { c.kill(); } catch {}
          };
          try {
            c.request('chat/cancel', { streamId: handle.streamId }, 5000)
              .then((r) => {
                const cancelled = !!(r && r.result && r.result.cancelled);
                // cancelled=false 有两种：内核明确说"这轮早就结束了"（正常），
                // 和内核压根没处理（异常）。前者不能杀进程 —— 那会把还在
                // 收尾的 stream 一起带走。只有"没应答"（超时/异常）才判不可信。
                if (!cancelled) console.log('[kernel] 内核回 cancelled=false：' + JSON.stringify((r && r.result) || {}));
              })
              .catch((e) => onUntrusted((e && e.message) || 'cancel 超时'));
          } catch (e) { onUntrusted((e && e.message) || 'cancel 发送失败'); }
        }
        // 正在跑的工具必须收口：否则前端永远停在「执行中…」，右侧活动列表
        // 挂着 terminal · running，看着像还在干活。
        for (const [tid, info] of toolStarts) {
          const name = (info && info.name) || '';
          const dur = info && info.t0 ? Date.now() - info.t0 : null;
          try {
            onToolCall({
              id: tid, tool: name, args: toolArgsById.get(tid) || '',
              output: '⏹ 已停止（用户中断）', status: 'error', durationMs: dur, at: Date.now(),
            });
          } catch {}
          // 事件流也要补一条 tool_result：右侧「最近活动」是从事件流读的（不看会话消息），
          // 不补的话那条 terminal · running 会一直挂着，看着像还在干活。
          try {
            E('tool_result', convId, {
              tcId: tid, tool: name, at: Date.now(), status: 'cancelled',
              durationMs: dur, isError: true, runId: handle.streamId || null,
            });
          } catch {}
        }
        toolStarts.clear();
        toolArgsById.clear();
        if (c && c.activeRuns) c.activeRuns.delete(handle);
        // ⚠ 这里绝不能自己置 finished：finish() 第一行就是 if (finished) return，
        // 提前置位 = onDone 永不回调 → 外壳的会话锁（runningConvs）永远不释放，
        // 用户点停止后再发消息就一直被「上一条任务还没跑完」挡住（实测踩过的死锁）。
        // run 生命周期事件统一由 agent-service 入账，这里不再重复发 run.cancelled。
        // opts.stopped === false 表示"不是用户按停止"（内核崩了），别当成功收尾。
        const stopped = !(opts && opts.stopped === false);
        finish(-1, reason || '⏹ 已停止', { stopped, note: reason || '⏹ 已停止' });
      },
      kill: () => handle.cancel(),
      _client: null,
    };
    cancels.set(convId, handle.cancel);

    (async () => {
      let client;
      try {
        client = getClient(cwd, mc);
        handle._client = client;
        (client.activeRuns = client.activeRuns || new Set()).add(handle);
        try {
          await ensureInit(client);
        } catch (e1) {
          // 实测（Windows + 智能应用控制机器）：外壳进程内的异步 spawn 偶尔会
          // 对任何子进程返回 code=5（ACCESS_DENIED）、stderr 全空、连 print 都没输出；
          // 同一时刻 spawnSync 却完全正常。内核因此起不来，用户看到「第一句话必失败」。
          // 兜底：spawnSync 是同步执行的，不受这条路径影响 —— 用它探一次，
          // 通过就说明环境没问题，丢掉死掉的 client 重拉；还不通过就如实报错。
          let probeOk = false;
          let probeNote = '';
          try {
            const cp = require('child_process');
            // 探的必须是"这台 python 本身能不能起来"，不是内核入口。
            // 原来写成 [...binArgs(), '-c', 'print(1)'] —— binArgs() 已经是
            // [run-acp.py]，再拼 -c 等于 `python run-acp.py -c print(1)`，
            // run-acp.py 不认这个参数，必然非 0 退出，于是 probeOk 永远是 false，
            // 整个兜底分支形同虚设。这里只跑真正能验证可执行性的最小命令。
            const r = cp.spawnSync(binPath(), ['-c', 'print(1)'], {
              encoding: 'utf8', timeout: 20000, windowsHide: true,
              env: buildEnv(mc, cwd),
            });
            probeOk = !r.error && r.status === 0;
            if (!probeOk) {
              probeNote = (r.error && r.error.code ? r.error.code + ' ' : '')
                + (r.error ? r.error.message : 'status=' + r.status)
                + ' ' + String(r.stderr || '').slice(-300);
            }
          } catch (e) { probeNote = (e && e.message) || String(e); }
          try { clients.delete(keyOf(cwd, mc)); } catch {}
          if (probeOk) {
            await new Promise(r => setTimeout(r, 400));
            client = getClient(cwd, mc);
            handle._client = client;
            (client.activeRuns = client.activeRuns || new Set()).add(handle);
            await ensureInit(client);
          } else {
            throw new Error('内核进程起不来' + (probeNote ? '（' + probeNote.trim() + '）' : '')
              + '。请重启一次 Nova；反复出现请看 ' + require('path').join(process.env.APPDATA || '', 'nova-desktop', 'kernel-exit.log'));
          }
        }
      } catch (e) {
        finish(-1, '✗ ' + (e.message || e));
        return;
      }
      if (finished) return;

      off = client.onNotification((msg) => {
        if (finished) return;
        const p = msg.params || {};
        // 只处理本会话的流（同一进程可能有并发 stream）
        if (p.streamId && handle.streamId && p.streamId !== handle.streamId) return;
        switch (msg.method) {
          case 'chat/streamChunk':
            if (p.delta) { try { onDelta(p.delta); } catch {} }
            break;
          case 'chat/toolCall': {
            const brief = preview(p.arguments);
            const tid = p.id || p.name;
            toolStarts.set(tid, { t0: Date.now(), name: p.name });
            toolArgsById.set(tid, brief);
            E('tool_call', convId, { tcId: tid, tool: p.name, at: p.at || Date.now(), status: 'running', runId: handle.streamId || null });
            try { onTool(`▸ ${p.name}${brief ? ' ' + brief : ''}`); } catch {}
            // 带上 id/status：壳按 id 幂等落库，否则所有工具会塌缩成同一条空记录
            if (onToolCall) { try { onToolCall({ id: tid, tool: p.name, args: brief, status: 'running', at: p.at || Date.now() }); } catch {} }
            break;
          }
          case 'chat/toolResult': {
            const text = preview(p.content, 300);
            try { onTool(`  ↳ ${p.is_error ? '✗ ' : ''}${text}`); } catch {}
            // 写文件成功后内核会带回校验结论，单独挑出来给前端看得清楚
            const checks = String(p.content || '').split('\n')
              .filter(l => l.startsWith('[校验]') || l.startsWith('[影响面]'));
            for (const line of checks.slice(0, 3)) {
              try { onTool(`  ${line}`); } catch {}
            }
            const tid = p.id || p.name;
            const rec = toolStarts.get(tid);
            const t0 = rec ? rec.t0 : null;
            toolStarts.delete(tid);
            const tcStatus = p.status || (p.is_error ? 'error' : 'done');
            E('tool_result', convId, {
              tcId: tid, tool: p.name, at: p.at || Date.now(),
              status: tcStatus,
              durationMs: t0 ? Date.now() - t0 : null,
              diff: checks.filter(l => l.startsWith('[影响面]')).join(' | ') || null,
              isError: !!p.is_error, runId: handle.streamId || null,
            });
            // 结果回填到同一条卡片（按 id 幂等更新），否则历史回放里只剩一个永远"执行中"的空卡片
            if (onToolCall) {
              try {
                onToolCall({
                  id: tid, tool: p.name, args: toolArgsById.get(tid) || '',
                  output: String(p.content == null ? '' : p.content).slice(0, 4000),
                  status: tcStatus, durationMs: t0 ? Date.now() - t0 : null,
                  at: p.at || Date.now(),
                });
              } catch {}
            }
            toolArgsById.delete(tid);
            break;
          }
          case 'chat/toolRetry': {
            // 内核自愈重试：第 attempt/max_retries 次。原先只进 Python 日志，
            // 用户完全看不到"工具在自动重试"，还以为卡死了。
            const brief = preview(p.error, 160);
            try { onTool(`⚠ ${p.name} 失败，自动重试 (${p.attempt}/${p.max_retries})${brief ? '：' + brief : ''}`); } catch {}
            E('tool.retry', convId, { tool: p.name, attempt: p.attempt, maxRetries: p.max_retries, error: brief, runId: handle.streamId || null });
            break;
          }
          case 'chat/notice': {
            // 运行级提示（模型请求失败后重试等）：只进运行日志，不进回答正文
            const text = String(p.text || '').trim();
            if (text) {
              /* 常规运维动作不该披着警告的外衣：内核把「上下文已压缩 N→M」
                 「创建快照」这类按设计定期发生的事也走 notice，外壳一律套 ⚠
                 会让用户看到满屏红色报错。这类用中性点号，只落到右栏。 */
              const routine = /压缩|快照|检查点|回滚|上下文/.test(text);
              try { onTool((routine ? '· ' : '⚠ ') + text); } catch {}
              E('run.notice', convId, { text: preview(text, 300), runId: handle.streamId || null });
            }
            break;
          }
          case 'chat/thinking': {
            // 推理模型在吐正文前的思考进度：刷新"活着"的心跳 + 给前端显示计时，
            // 否则前端一直停在"正在思考…"，外壳看门狗到点会当成卡死杀掉
            if (onThinking) { try { onThinking({ seconds: p.seconds || 0, chars: p.chars || 0 }); } catch {} }
            break;
          }
          case 'chat/plan': {
            // update_plan：计划清单快照 → 事件流留痕 + onTool 结构化标记（agent-service 识别后推前端卡片）
            E('plan.update', convId, { steps: p.steps, runId: handle.streamId || null });
            try { onTool('__plan__' + JSON.stringify(p.steps || [])); } catch {}
            break;
          }
          case 'chat/completionVerdict': {
            // 内核按自己数出来的证据给结论：真落盘/真跑命令才算 verified，
            // 只读只聊一律 claimed。模型嘴上说"已修改"在这里没有分量。
            const v = String(p.verdict || 'claimed');
            handle.verdict = {
              verdict: v, wroteFiles: p.wroteFiles || 0, ranCommands: p.ranCommands || 0,
              toolErrors: p.toolErrors || 0, reason: String(p.reason || ''),
            };
            E('verdict', convId, { ...handle.verdict, runId: handle.streamId || null });
            break;
          }
          case 'chat/streamDone':
            if (p.sessionId && convId) {
              sessions.set(convId, p.sessionId);
              try { if (storeV2) storeV2.setSessionId(convId, p.sessionId); } catch {}
            }
            if (p.verdict && !handle.verdict) {
              handle.verdict = {
                verdict: String(p.verdict.verdict || 'claimed'),
                wroteFiles: p.verdict.wroteFiles || 0,
                ranCommands: p.verdict.ranCommands || 0,
                toolErrors: p.verdict.toolErrors || 0,
                reason: String(p.verdict.reason || ''),
              };
              E('verdict', convId, { ...handle.verdict, runId: handle.streamId || null });
            }
            if (p.usage && convId) {
              const u = p.usage || {};
              E('usage', convId, {
                inTokens: Number(u.input_tokens) || 0,
                outTokens: Number(u.output_tokens) || 0,
                // 前缀缓存命中：内核已经算好，之前外壳没接这一项，
                // 于是 /api/usage 和 events 里永远看不到命中率，优化全靠猜。
                cachedTokens: Number(u.cached_tokens) || 0,
                totalTokens: Number(u.total_tokens) || 0,
                cost: Number(u.estimated_cost) || 0,
                // 网关回了实付金额就是人民币且非估算；否则是本地价目表的美元估算。
                // 不带这个标记，面板上的数字到底能不能信就分不清。
                costCurrency: u.cost_currency || 'USD',
                costBilled: u.cost_billed || 0,
                latencyMs: Date.now() - started,
                model: (mc && mc.model) || null,
                source: 'kernel', runId: handle.streamId || null,
              });
            }
            // run.done 事件已收敛到 agent-service 统一入账，这里只负责收尾回调
            finish(0, null, handle.verdict ? { verdict: handle.verdict } : undefined);
            break;
          case 'chat/streamError':
            finish(-1, '✗ ' + (p.error || 'nova-kernel 执行失败'));
            break;
          default:
            break;
        }
      });

      // 审批：内核命中规则时发 chat/approvalRequest，这里转成前端审批弹窗（dangerHandler 通道）
      const { mode, keywords } = approvalMode();
      const askApproval = (p) => {
        if (typeof dangerHandler !== 'function') return Promise.resolve(false);
        return Promise.resolve(dangerHandler({
          tool: p.tool || '',
          args: typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments || {}),
          hit: p.hit || '',
          reason: mode === 'all' ? '审批模式：全部工具调用都需要确认' : undefined,
          convId: convId || null,
        })).catch(() => false);
      };

      let resumeSid = convId ? sessions.get(convId) : null;
      if (!resumeSid && convId && storeV2) {
        try { resumeSid = storeV2.getSessionId(convId); } catch {}
        if (resumeSid) sessions.set(convId, resumeSid);
      }
      // run.start 事件已收敛到 agent-service 统一入账（原来 nova-kernel 路径独有，
      // codex/hermes 路径没有；现在所有 agent 的 run 生命周期都在一处记录）
      try {
        const res = await client.request('chat/stream', {
          message: prompt,
          // 多模态图片：base64 数组或 http URL，内核 append 到本轮 user 消息
          ...(Array.isArray(images) && images.length ? { images: images.filter(x => typeof x === 'string' && x) } : {}),
          model: (mc && mc.model) || 'auto',
          autoApprove: mode === 'none',
          approvalMode: mode,
          ...(mode !== 'none' ? { denyPatterns: keywords } : {}),
          ...(convId && resumeSid ? { sessionId: resumeSid } : {}),
          // 画布分区：内核工具上下文需要 convId，save_artifact 才能写对目录
          ...(convId ? { convId } : {}),
          // Intent gate: answer mode passes [] -> kernel discloses zero tool schemas.
          ...(Array.isArray(toolMask) ? { toolMask } : {}),
          // Task anchor: pin the task across restart/resume.
          ...(taskAnchor ? { taskAnchor, sourceTurn: Number(sourceTurn) || 0 } : {}),
        }, 30000);
        if (res && res.error) {
          finish(-1, '✗ ' + (res.error.message || 'chat/stream 调用失败'));
          return;
        }
        if (res && res.result && res.result.streamId) {
          handle.streamId = res.result.streamId;
          asksByStream.set(handle.streamId, askApproval);
          if (typeof askUserHandler === 'function') inputsByStream.set(handle.streamId, askUserHandler);
          // 断点续跑：sessionId 随 chat/stream 同步应答提前返回，立刻落库。
          // 早先只在 streamDone 才记——run 崩溃后外壳不知道 sid，下一条
          // 消息会开全新会话，内核里保存的检查点永远用不上。
          if (res.result.sessionId && convId) {
            sessions.set(convId, res.result.sessionId);
            try { if (storeV2) storeV2.setSessionId(convId, res.result.sessionId); } catch {}
          }
        }
      } catch (e) {
        finish(-1, '✗ ' + (e.message || e));
      }
    })();

    return handle;
  }

  function stop(convId) {
    const cancel = cancels.get(convId);
    if (cancel) { try { cancel(); } catch {} }
  }

  function shutdown() {
    for (const client of clients.values()) client.kill();
    clients.clear();
  }

  // ===== 内核进程池：空闲回收 =====
  // 池的键是 workspace::model::baseUrl::contextWindow —— 换一个模型或换一个项目
  // 就是一个新进程，而每个 Python 内核常驻 150~250MB。原来只增不减：
  // 一天里来回切几次模型，内存就被一堆再也不用的内核吃干净了，
  // 表现是"用久了越来越卡、最后崩"。
  // 这里按活性回收：10 分钟没任何流量且名下没有活跃 run 就杀。
  const IDLE_MS = Number(process.env.NOVA_KERNEL_IDLE_MS) || 10 * 60 * 1000;
  const evictTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, client] of clients) {
      const active = client.activeRuns ? client.activeRuns.size : 0;
      if (active > 0) continue;                       // 有 run 在用，绝不回收
      if (now - (client.lastUsed || client.createdAt || now) < IDLE_MS) continue;
      clients.delete(key);
      try { client.kill(); } catch {}
      try { console.log(`[kernel] 回收空闲内核进程（${key.split('::').slice(0, 2).join('::')}，空闲 ${Math.round((now - client.lastUsed) / 60000)} 分钟）`); } catch {}
    }
  }, 60 * 1000);
  if (evictTimer.unref) evictTimer.unref();

  /** 给 /api/health 用：进程池现状 */
  function stats() {
    const now = Date.now();
    let alive = 0, activeRuns = 0, oldestIdleMin = 0;
    for (const c of clients.values()) {
      if (c.alive) alive++;
      activeRuns += c.activeRuns ? c.activeRuns.size : 0;
      const idle = Math.round((now - (c.lastUsed || now)) / 60000);
      if (idle > oldestIdleMin) oldestIdleMin = idle;
    }
    return { clients: clients.size, alive, activeRuns, oldestIdleMin, idleEvictMin: Math.round(IDLE_MS / 60000) };
  }

  /** 人工接管浏览器：挑最近活动的内核，直接 tools/call 调 browser，不走 LLM。
      浏览器面板是附加体验，多会话时取「有活跃 run 的最近使用」那个，够用。 */
  async function browserAct(args) {
    let chosen = null;
    let best = -1;
    for (const c of clients.values()) {
      if (!c.alive) continue;
      const runs = c.activeRuns ? c.activeRuns.size : 0;
      const score = runs * 1e12 + (c.lastUsed || c.createdAt || 0);
      if (score > best) { best = score; chosen = c; }
    }
    if (!chosen) throw new Error('内核未运行——先在对话里让 AI 打开网页');
    const res = await chosen.request('tools/call', {
      name: 'browser',
      arguments: Object.assign({}, args || {}, { manual: true }),
    }, 20000);
    if (res && res.error) throw new Error(res.error.message || '内核拒绝了该操作');
    const r = res && res.result;
    if (!r) throw new Error('内核没有返回结果');
    if (r.isError) {
      const text = (r.content || []).map(x => x && x.text || '').join(' ');
      throw new Error(text.slice(0, 200) || '操作失败');
    }
    return r;
  }

  return { run, stop, shutdown, binPath, stats, browserAct };
};
