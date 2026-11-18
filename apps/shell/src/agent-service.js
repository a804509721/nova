// ============================================================
// Nova — Agent 执行服务
// 封装 codex / hermes 两个真实 agent 的进程调用，以及
// 任务调度（startRun/runOneRequest）、接力协作（runRelay）、
// 群聊讨论（runDiscuss/stopDiscuss）、审批（pendingApprovals）
// 依赖注入：factory({ config, store, models, skills, utils }) → agentService
// ============================================================
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execSync, execFileSync } = require('child_process');
const createNovaKernelAdapter = require('./agents/nova-kernel.adapter');
const { verifyCompletion, classifyTool, pickCheckDir, isInternalPath } = require('./completion-gate');
const {
  resolveBin, spawnTool, buildHermesArgv, writeQueryFile, parseHermesEvent, splitLines, buildCodexArgv,
  parseDshEvent, probeBin, explainSpawnError,
} = require('./agents/exec');
const { identityText } = require('./identity-bridge');
const wsReplay = require('./ws-replay');

module.exports = function createAgentService({ config, store, models, skills, utils, nodeService, broadcast, storeV2, getLiveWs }) {
  const { safeSend: _rawSafeSend, findDanger } = utils;
  const findModel = models.findModel;

  // 断线重放：凡带 convId 的实时消息，先盖单调 seq 存进有界缓冲再发。
  // 客户端重连后带 lastSeq 请求补发，断线期间的 delta / tool / done 就不丢，
  // 不必刷新页面重拉历史。无 convId 的连接级消息（pong/running_list）不缓冲。
  // 这里在本服务作用域内重定向 safeSend，所有现有调用点自动带上缓冲，零遗漏；
  // 不改动 utils 里的原函数，避免影响 ws-handler 等其它使用者。
  //
  // 另外：run 的回调闭包里握着的是开工那一刻的 ws。浏览器重连后那条已经死了，
  // 不换目标的话输出全写进死 socket（表现就是「看不到回复，刷新才有」）。
  //
  // 带 convId 的消息（start/delta/flush/done/tool…）不再投给「最近说话的连接」：
  // 多标签页时每个标签 8s 一次心跳会互抢 lastActiveWs，把 A 会话的输出投给
  // 正在看 B 的标签，前端 convId 守卫一比对就把消息吞了 → 看不到、刷新才有。
  // 改为广播给所有在线连接，前端按 m.convId !== currentConv 自己决定显不显示：
  // 看 A 的标签收到 A 的增量，看 B 的标签自动丢弃。死 socket 由 safeSend 吞异常跳过。
  const safeSend = (ws, obj) => {
    try {
      if (obj && obj.convId) {
        const stamped = wsReplay.record(obj.convId, obj); // 只在这里盖一次 seq
        // 渠道（微信等）虚拟连接发起的 run：给事件盖上来源标记再广播。
        // 浏览器收到 channel 非 web 的事件就知道"这不是我眼前这段对话在跑"，
        // 不会再把 currentConv 切到渠道会话、把对方回复画进你的对话里。
        const out = (ws && ws.__virtual && ws.__channel)
          ? Object.assign({}, stamped, { channel: ws.__channel })
          : stamped;
        if (typeof broadcast === 'function') {
          broadcast(out);
          // 虚拟连接（微信等通道塞进来的"假 ws"）不在广播列表里，必须单独投递。
          // 之前这里直接 return，导致微信通道永远收不到 delta/done，每条消息都只能
          // 等 8 分钟兜底超时，用户看到的是「（执行失败：超时）」。
          if (ws && ws.__virtual) _rawSafeSend(ws, stamped);
          return;
        }
        return _rawSafeSend(ws, out); // 兜底：没注入 broadcast 时发原连接
      }
    } catch {}
    let target = ws;
    try {
      if (!target || target.readyState !== 1) target = (typeof getLiveWs === 'function' && getLiveWs()) || target;
    } catch {}
    return _rawSafeSend(target, obj);
  };

  // ===== 工作区初始化（项目目录 + git 仓库）=====
  // 目录 = 当前项目根（随项目切换），无项目时退回默认工作区
  function currentProjectDir() {
    const { current, projects } = store.listProjects();
    const cur = projects.find(p => p.id === current);
    if (!cur) return config.defaultProject;
    return path.join(config.defaultProject, cur.dir || cur.id);
  }
  function ensureWorkspace() {
    const proj = currentProjectDir();
    if (!fs.existsSync(proj)) fs.mkdirSync(proj, { recursive: true });
    if (!fs.existsSync(path.join(proj, '.git'))) {
      try {
        execSync('git init -q', { cwd: proj, stdio: ['ignore', 'ignore', 'ignore'] });
        execSync('git config user.email nova@localhost', { cwd: proj, stdio: ['ignore', 'ignore', 'ignore'] });
        execSync('git config user.name nova', { cwd: proj, stdio: ['ignore', 'ignore', 'ignore'] });
        fs.writeFileSync(path.join(proj, 'README.md'), '# Nova 工作区\n');
        execSync('git add .', { cwd: proj, stdio: ['ignore', 'ignore', 'ignore'] });
        execSync('git commit -qm init', { cwd: proj, stdio: ['ignore', 'ignore', 'ignore'] });
      } catch (e) {}
    }
  }

  // ===== Codex agent 执行（JSON 事件流，turn.completed 即完成）=====
  // 定位：把 codex 当作"Nova 里持续陪伴用户的编程助手"，像飞书对话那样，既能日常问答、也能动手改项目。
  // codex 真·多轮会话：会话 id 持久化在 conv 的 codexSession 字段{id,project}，跨 Nova 重启也能 resume。
  // 首轮 exec 建会话抓 thread_id 写回 store；后续轮 exec resume 续聊。
  // 从 codex item 提取工具名 + 参数（command_execution / function_call / tool_call 三种形态兼容）
  function extractToolCall(item) {
    let tool = '';
    let args = '';
    if (item.type === 'command_execution') {
      // codex 把所有命令执行都报成 command_execution。以前一律标成 bash，
      // 但 Windows 上实际跑的是 PowerShell，日志看着像 Linux，容易误判。
      const cmd = String(item.command || '');
      tool = /powershell|\bpwsh\b/i.test(cmd) ? 'powershell'
        : /\bcmd\.exe\b/i.test(cmd) ? 'cmd'
        : /(?:^|[\s"'/])(?:bash|sh|zsh)(?:\.exe)?(?:\s|"|$)/i.test(cmd) ? 'bash'
        : 'exec';
      args = cmd;
    } else {
      tool = item.name || item.command || '';
      if (item.arguments != null) {
        try {
          const a = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments;
          args = a && typeof a === 'object' ? JSON.stringify(a) : String(a);
        } catch { args = String(item.arguments); }
      }
    }
    return { tool, args };
  }

  function runCodex(prompt, onDelta, onTool, onDone, convId, onToolCall, dangerHandler, modelCfg) {
    ensureWorkspace();
    const proj = currentProjectDir();
    // 复用会话须满足：已有 id 且所属项目仍是当前项目(切项目视为新会话，避免新旧项目上下文混淆)
    const conv = convId ? store.getConversation(convId) : null;
    const sess = conv ? conv.codexSession : null;
    const existing = (sess && sess.id && sess.project === proj) ? sess : null;
    // 首轮初始化注入：git 状态 + Nova 已存的早期历史(升级前聊过也连贯)；后续轮 codex 自己有真记忆，不再注入
    let wsState = '';
    let initialHistory = '';
    if (!existing) {
      try {
        const gopt = { cwd: proj, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
        const stat = execSync('git diff HEAD --stat', gopt).toString().trim();
        const por = execSync('git status --porcelain', gopt).toString().trim();
        wsState = (stat || por)
          ? ('当前项目改动概览：' + (stat || ('共 ' + por.split('\n').filter(Boolean).length + ' 个文件有未提交改动')))
          : '当前项目工作区干净（无未提交改动）';
      } catch (e) { wsState = ''; }
      if (convId) {
        try {
          const c = store.getConversation(convId);
          const ms = (c && c.messages) || [];
          const hist = ms.filter(m => (m.role === 'user' || m.role === 'assistant') && m.content).slice(-10)
            .map(m => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content).slice(0, 800)}`).join('\n');
          if (hist) initialHistory = `\n\n【本会话此前的对话历史，供开局参考，延续这之前的交流】\n${hist}`;
        } catch (e) {}
      }
    }
    // 首轮：带"持续编程助手"人设 + 项目状态；后续轮：直接续聊(codex 有真记忆)
    const effPrompt = existing
      ? String(prompt || '')
      : `你是 Nova 里用户在一个项目上长期配合的编程助手（代号 codex）。用自然语言和用户正常对话，就像飞书里的助手和用户聊天一样：
- 用户问问题，直接清楚、简洁地回答；
- 用户让你改/写/建/调试/运行项目里的东西，就动手去做，改完后用一两句说明你改了什么、现在什么状态；
- 保持连贯：后续每一轮都会基于本会话延续，不要把用户当陌生人重新介绍项目；
- 不要为了显得"在干活"而去动无关文件，专注于用户当下的诉求。
${wsState ? ('现在项目状态：' + wsState) : ''}${initialHistory}

现在用户的消息：
${prompt}`;
    const started = Date.now();
    let cancelled = false;
    let activeProc = null;
    // Windows 上 codex 的 workspace-write 沙箱在某些机器起不来
    // （exec_command 报 CryptUnprotectData failed / Failed to create unified exec），
    // 表现为：对话正常、一调工具就失败。这种情况降级到 danger-full-access 重试一次，
    // 没有 OS 级沙箱，但至少能干活，且会明确告知用户。
    let sandboxEscalated = false;
    let escalating = false;

    function startAttempt(attempt, attemptPrompt) {
      const sessNow = convId ? (store.getConversation(convId) || {}).codexSession : null;
      const resumable = (sessNow && sessNow.id && sessNow.project === proj) ? sessNow : existing;
      // 沙箱策略：默认 workspace-write + approval_policy=never（非交互模式不问人，
      // 越权操作被 OS 级沙箱直接拒）。旧版 --dangerously-bypass-approvals-and-sandbox
      // 全关 codex 自带沙箱，而 Nova 的危险命令闸是 item.started 之后才 SIGSTOP——
      // 命令实际已跑过，"闸门"只在 UI 上成立。有 OS 沙箱兜底后，滞后窗口期的
      // 破坏面被圈禁在工作区内。恢复旧行为：NOVA_CODEX_SANDBOX=off。
      // 注意 exec resume 子命令不接受 -s/--approve-for-me，但 -c 配置覆盖两种模式通用。
      const sbx = sandboxEscalated ? 'danger-full-access' : String(config.codexSandbox || 'workspace-write');

      // 上游覆盖：codex 读全局 ~/.codex/config.toml 里的 provider，那里可能指向
      // 本机 8799 的路由代理。代理没跑（重装丢配置 / 没启）时，codex 进程能起来，
      // 但每次调用都 502，用户看到的是一串 "Reconnecting..."。
      // 在 models.json 的 codex 条目里填 baseUrl + apiKey 即可覆盖本次运行的上游，
      // 不动用户的全局 codex 配置（那是 Codex 应用自己在用的）。
      const up = (modelCfg && modelCfg.baseUrl && modelCfg.apiKey) ? modelCfg : null;
      const upstreamArgs = up ? [
        '-c', 'model_provider=nova_upstream',
        '-c', 'model_providers.nova_upstream.name="nova_upstream"',
        '-c', `model_providers.nova_upstream.base_url="${up.baseUrl}"`,
        '-c', 'model_providers.nova_upstream.wire_api="responses"',
        '-c', 'model_providers.nova_upstream.env_key="NOVA_CODEX_KEY"',
        '-c', 'model_providers.nova_upstream.requires_openai_auth=false',
      ] : [];
      const modelArgs = (up && up.model) ? ['-m', String(up.model)] : [];
      let buf = '';
      let doneSent = false;
      let sawTurnEnd = false;
      let pausedForApproval = false;
      const env = {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: proj,
        ...(up ? { NOVA_CODEX_KEY: up.apiKey } : {}),
      };
      // 起进程：argv 直起，不再经 /bin/sh（Windows 上根本不存在这个 shell，
      // 老实现等于让 codex 通道在 Windows 上必然失败）。沙箱用 -c key=value
      // 两个独立参数，引号由我们自己掌握，不需要 shell 帮我们剥。
      // stdio[0]='ignore' 等价于旧命令里的 `< /dev/null`，不需要 shell 重定向。
      const { exe, args } = buildCodexArgv({
        bin: resolveBin(config.codexBin || 'codex'),
        sandbox: sbx,
        network: config.codexSandboxNet !== false,
        resumeId: resumable ? resumable.id : null,
        prompt: attemptPrompt,
      });
      // 上游覆盖的 -c / -m 必须落在位置参数之前：resumeId 与 prompt 都是位置参数，
      // 插在 --skip-git-repo-check 之后、resumeId 之前就一定能被 codex 当 flag 解析。
      if (upstreamArgs.length) {
        const at = args.indexOf('--skip-git-repo-check') + 1;
        args.splice(at, 0, ...upstreamArgs, ...modelArgs);
      }
      // 起进程可能**同步抛错**（EPERM / ENOENT 在部分平台是同步抛，而不是 error 事件）。
      // 之前这里没有 try：一次 spawn 失败会把整个工作台进程带走——
      // 实测踩到过（沙箱里点一下 codex，服务直接退出）。适配器崩可以，
      // 但只能死这一个 run。
      let proc;
      try {
        proc = spawnTool(exe, args, { cwd: proj, env, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        // 报错要给人话 + 下一步动作，不是裸的 "spawn EPERM"（用户实测：看不懂，以为产品坏了）
        onTool('✗ ' + explainSpawnError('codex', e));
        try { onDone(-1, '0'); } catch {}
        return;
      }
      activeProc = proc;

      const finish = (code, elapsed) => {
        if (doneSent) return;
        doneSent = true;
        try { onDone(code, elapsed); } catch {}
        if (sawTurnEnd && !cancelled) { try { proc.kill('SIGKILL'); } catch {} }
      };

      proc.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          let evt;
          try { evt = JSON.parse(line); } catch { onDelta(line + '\n'); continue; }
          const t = evt.type || '';
          if (t === 'thread.started') {
            if (convId && evt.thread_id) {
              const cur = (store.getConversation(convId) || {}).codexSession;
              if (!cur || cur.id !== evt.thread_id) store.setConversationMeta(convId, { codexSession: { id: String(evt.thread_id), project: proj } });
            }
          } else if (t === 'item.started') {
            const item = evt.item || {};
            if (item.type === 'command_execution' || item.type === 'tool_call' || item.type === 'function_call') {
              const { tool, args } = extractToolCall(item);
              const id = item.id || item.call_id || ('t' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
              if (onToolCall) onToolCall({ type: 'tool_call', id, tool, args, output: '', status: 'running' });
              else if (tool) onTool('⚙ ' + (args ? tool + ' ' + args : tool));
              // 危险命令审批闸：暂停后续解析，等审批结果；保留未解析数据在下一次输出时恢复
              if (dangerHandler && item.type === 'command_execution' && !pausedForApproval) {
                const apprCfg = skills.getApprovals() || {};
                const hit = (utils.approvalMode(apprCfg) === 'danger') ? findDanger(args, apprCfg.dangerousKeywords) : null;
                if (hit) {
                  pausedForApproval = true;
                  try { proc.kill('SIGSTOP'); } catch {}
                  dangerHandler({ id, tool, args, hit, convId: convId || null }).then(allow => {
                    if (!allow) {
                      try { proc.kill('SIGKILL'); } catch {}
                      finish(-2, ((Date.now() - started) / 1000).toFixed(1));
                    } else {
                      try { proc.kill('SIGCONT'); } catch {}
                    }
                    pausedForApproval = false;
                  });
                  break;
              }
            }
          }
          } else if (t === 'item.completed') {
            const item = evt.item || {};
            if (item.type === 'agent_message' && item.text) onDelta(item.text);
            else if (item.type === 'error') {
              const m = item.message || '';
              if (!m.includes('Model metadata')) onTool('✗ ' + m);
            } else if (item.type === 'command_execution' || item.type === 'tool_call' || item.type === 'function_call') {
              const { tool, args } = extractToolCall(item);
              const output = item.output || item.aggregated_output || item.result || '';
              const id = item.id || item.call_id || ('t' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
              if (onToolCall) onToolCall({ type: 'tool_call', id, tool, args, output: String(output).slice(0, 5000), status: 'done' });
              else if (tool) onTool('⚙ ' + (args ? tool + ' ' + args : tool));
            }
          } else if (t === 'turn.completed') {
            sawTurnEnd = true;
            finish(0, ((Date.now() - started) / 1000).toFixed(1));
          } else if (t === 'turn.failed' || t === 'error') {
            sawTurnEnd = true;
            const em = (evt.error && evt.error.message) || evt.message || '';
            if (em && !em.includes('Model metadata')) onTool('✗ ' + em);
            finish(-1, ((Date.now() - started) / 1000).toFixed(1));
          }
        }
      });
      proc.stderr.on('data', chunk => {
        const s = chunk.toString('utf8').trim();
        // 沙箱起不来的信号：DPAPI 解不开 / 命令执行器被拒。只在第一次出现时处理，
        // 之后可能还有多条同样的行，不能反复重启进程。
        if (!sandboxEscalated && !escalating && sbx === 'workspace-write'
            && /CryptUnprotectData|Failed to create unified exec/i.test(s)) {
          escalating = true;
          sandboxEscalated = true;
          onTool('⚠️ Windows 沙箱无法启动命令执行（DPAPI 受限），已切换到 danger-full-access 重试');
          try { proc.kill('SIGKILL'); } catch {}
          setTimeout(() => { if (!cancelled) startAttempt(attempt, attemptPrompt); }, 120);
          return;
        }
        const noise = ['Reading additional input', 'Model metadata', 'request_user_input', 'OutputTextDelta without active item', 'ReasoningSummaryDelta without active item', 'ReasoningSummaryPartAdded without active item'];
        if (s && !noise.some(n => s.includes(n))) onTool(s);
      });
      proc.on('close', code => {
        if (escalating) { escalating = false; return; } // 升级重试中，忽略这次退出
        if (activeProc === proc) activeProc = null;
        if (doneSent || sawTurnEnd) {
          finish(code == null ? 0 : code, ((Date.now() - started) / 1000).toFixed(1));
          return;
        }
        const cleanExitNoCompletion = typeof code !== 'number' || code === 0;
        if (attempt === 0 && cleanExitNoCompletion && !cancelled) {
          setTimeout(() => {
            if (cancelled) return;
            onTool('⚠️ Codex 流提前中断（exit=' + (code == null ? 'null' : code) + '），已自动续跑一次');
            startAttempt(1, `上一次执行在上游被截断，但没有产生最终完成事件。请基于当前会话和已有工具结果继续完成任务，不要重复已经说过的内容。原始请求是：${effPrompt}`);
          }, 200);
          return;
        }
        onTool('✗ codex 异常退出(exit=' + (code == null ? 'null' : code) + ')，未收到完成事件');
        finish(cleanExitNoCompletion ? -1 : code, ((Date.now() - started) / 1000).toFixed(1));
      });
      proc.on('error', err => {
        if (activeProc === proc) activeProc = null;
        onTool('✗ ' + explainSpawnError('codex', err));
        finish(-1, '0');
      });
    }

    startAttempt(0, effPrompt);
    return {
      kill(signal = 'SIGTERM') {
        cancelled = true;
        try { activeProc && activeProc.kill(signal); } catch {}
      },
      cancel() {
        cancelled = true;
        try { activeProc && activeProc.kill('SIGTERM'); } catch {}
      }
    };
  }

  // ===== Hermes agent 执行（chat --query-file + stream-json）=====
  // 旧实现 spawn('/bin/sh', ['-c', `exec hermes -z ... --stream`]) 三个问题都是致命的：
  //   ① `/bin/sh` 在 Windows 上不存在 → 通道必然 ENOENT（"启动失败"）；
  //   ② `hermes -z` 没有 `--stream` 选项（文档里 -z 只接 -m / --provider /
  //      --usage-file），argparse 会以 2 退出；
  //   ③ 就算跑通，`-z` 的契约是"只输出最终文本"，stdout 没有工具事件——
  //      前端全程只有一个"正在思考"，一张工具卡都不会有。
  // 改用 `chat --query-file --format stream-json`：prompt 走文件（零转义），
  // 事件是结构化 JSONL，工具卡、失败原因、token 用量都拿得到。
  function runHermes(modelCfg, prompt, onDelta, onTool, onToolCall, onDone, convId) {
    ensureWorkspace();
    const started = Date.now();
    let queryFile = '';
    let doneSent = false;
    let buf = '';
    let toolSeq = 0;
    const pending = new Map(); // 工具名 → 最近一次 tool_start 的 id

    const finish = (code, extra) => {
      if (doneSent) return;
      doneSent = true;
      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      try { onDone(code, elapsed, extra); } catch {}
      if (queryFile) { try { fs.unlinkSync(queryFile); } catch {} queryFile = ''; }
    };

    const emitToolCall = payload => {
      if (onToolCall) onToolCall(payload);
      else if (payload.tool) onTool('⚙ ' + payload.tool + (payload.args ? ' ' + payload.args : ''));
    };

    let proc;
    try {
      queryFile = writeQueryFile(prompt, 'hermes');
      const { exe, args } = buildHermesArgv({
        bin: resolveBin(config.hermesBin || 'hermes'),
        queryFile,
        model: (modelCfg && modelCfg.model) || undefined,
        provider: (modelCfg && modelCfg.hermesProvider) || undefined,
        source: 'nova',
      });
      proc = spawnTool(exe, args, { cwd: currentProjectDir(), env: process.env });
    } catch (e) {
      onTool('✗ ' + explainSpawnError('hermes', e));
      finish(-1);
      return { kill() {}, cancel() {} };
    }

    proc.stdout.on('data', chunk => {
      const [lines, rest] = splitLines(buf + chunk.toString('utf8'));
      buf = rest;
      for (const line of lines) {
        const ev = parseHermesEvent(line);
        if (ev.kind === 'delta') {
          if (ev.text) onDelta(ev.text);
        } else if (ev.kind === 'session') {
          if (convId && ev.sessionId) {
            try { store.setConversationMeta(convId, { hermesSession: { id: ev.sessionId } }); } catch {}
          }
        } else if (ev.kind === 'tool_start') {
          const id = 'h' + (++toolSeq) + '_' + Date.now().toString(36);
          pending.set(ev.name, id);
          emitToolCall({
            type: 'tool_call', id, tool: ev.name,
            args: ev.input ? JSON.stringify(ev.input).slice(0, 500) : '',
            output: '', status: 'running',
          });
        } else if (ev.kind === 'tool_result') {
          const id = pending.get(ev.name) || ('h' + (++toolSeq) + '_' + Date.now().toString(36));
          pending.delete(ev.name);
          emitToolCall({
            type: 'tool_call', id, tool: ev.name,
            output: String(ev.output || '').slice(0, 5000),
            status: ev.isError ? 'error' : 'done',
          });
        } else if (ev.kind === 'result') {
          if (ev.text) onDelta(ev.text);
          if (ev.error) onTool('✗ ' + ((ev.error && ev.error.message) || ev.error));
          if (ev.replayGap) onTool('⚠ 上游流曾经断开，正文可能不完整（hermes 报 replay_gap）');
          finish(typeof ev.exitCode === 'number' ? ev.exitCode : 0, { tokens: ev.tokens });
        }
        // kind === 'log' / 'ignore'：不进正文。日志塞进回答会污染结论。
      }
    });
    proc.stderr.on('data', chunk => {
      const s = chunk.toString('utf8').trim();
      if (s) onTool(s.slice(0, 400));
    });
    proc.on('error', err => {
      onTool('✗ ' + explainSpawnError('hermes', err));
      finish(-1);
    });
    proc.on('close', code => { finish(code == null ? 0 : code); });

    return {
      kill() {
        try { proc.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 1500);
      },
      cancel() { this.kill(); },
    };
  }

  // ===== dsh (DeepSeek Harness) agent 执行 —— 经宿主 dsh-agent-http 服务（容器内 node20 跑不了 dsh，由宿主 node22 跑 headless）=====
  // 工具卡：服务端若在 SSE 里给结构化事件（tool_call / toolCall / tool_use），
  // 就渲染成卡片；只给文本 tool 时退回一行日志。之前这里完全没有 onToolCall，
  // dsh 任务的工具调用永远是"一行灰字"，和 hermes/node 修之前一样。
  const DSH_AGENT_URL = process.env.DSH_AGENT_URL || '';
  function runDsh(prompt, onDelta, onTool, onToolCall, onDone) {
    const started = Date.now();
    let doneSent = false, aborted = false, toolSeq = 0;
    const finish = (code, elapsed) => { if (doneSent) return; doneSent = true; try { onDone(code, elapsed); } catch {} };
    const emitTool = payload => {
      if (onToolCall) { try { onToolCall(payload); return; } catch {} }
      if (payload && payload.tool) onTool('⚙ ' + payload.tool + (payload.args ? ' ' + payload.args : ''));
    };
    (async () => {
      try {
        const resp = await fetch(DSH_AGENT_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt }), signal: AbortSignal.timeout(600000)
        });
        if (!resp.ok || !resp.body) { onTool('✗ dsh 服务异常: HTTP ' + resp.status); finish(-1, ((Date.now()-started)/1000).toFixed(1)); return; }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const evt = buf.slice(0, idx); buf = buf.slice(idx + 2);
            const dl = evt.split('\n').find(l => l.startsWith('data: '));
            if (!dl) continue;
            let j; try { j = JSON.parse(dl.slice(6)); } catch { continue; }
            const ev = parseDshEvent(j);
            if (ev.kind === 'delta') { if (ev.text) onDelta(ev.text); }
            else if (ev.kind === 'done') finish(ev.code, ev.elapsed ?? ((Date.now()-started)/1000).toFixed(1));
            else if (ev.kind === 'tool') {
              const id = ev.id || ('d' + (++toolSeq) + '_' + Date.now().toString(36));
              emitTool({
                type: 'tool_call', id, tool: ev.tool,
                args: String(ev.args || '').slice(0, 500),
                output: String(ev.output || '').slice(0, 5000),
                status: ev.status || 'done',
              });
            }
          }
        }
        finish(0, ((Date.now()-started)/1000).toFixed(1));
      } catch (e) {
        if (!aborted) { onTool('✗ dsh 调用失败: ' + (e.message || e)); finish(-1, ((Date.now()-started)/1000).toFixed(1)); }
      }
    })();
    return { cancel: () => { aborted = true; } }; // 前端取消：dsh 经宿主跑，无法强杀进程，仅标记停止输出
  }

  // ===== 远程节点 agent 执行（把任务派给远程机器上的 agent 节点）=====
  function runOnNode(modelCfg, prompt, onDelta, onTool, onToolCall, onDone) {
    const cb = {
      onDelta, onTool, onToolCall, onDone,
      onError: err => { onTool('✗ ' + err); onDone(-1, '0'); },
    };
    return nodeService.runOnNode(modelCfg.nodeId, prompt, modelCfg, cb);
  }

  // ===== Agent 注册表（动态）：type -> run(modelCfg, prompt, onDelta, onTool, onDone) =====
  // 早期是写死的 if/else，新 agent 只能改代码→重构为注册表，外部可 registerAgent 热插拔。
  // 所有 run 统一签名 (modelCfg, prompt, onDelta, onTool, onDone)。
  const AGENTS = new Map();
  function registerAgent(type, run) { AGENTS.set(type, run); }
  const DEFAULT_AGENT = 'nova-kernel';
  // 内置 agent（包装掉旧的 (prompt,...) 签名，统一为 (modelCfg,...)）
  registerAgent('hermes', (mc, p, d, t, tc, o, conv) => runHermes(mc, p, d, t, tc, o, conv));
  registerAgent('codex',  (mc, p, d, t, tc, o, conv, dh) => runCodex(p, d, t, o, conv, tc, dh));
  registerAgent('dsh',    (mc, p, d, t, tc, o) => runDsh(p, d, t, tc, o));
  registerAgent('node',   (mc, p, d, t, tc, o) => runOnNode(mc, p, d, t, tc, o));

  // ===== nova-kernel 执行器（独立 Python 内核，走 ACP JSON-RPC over stdio）=====
  // 不把内核代码搬进 Nova 的进程：nova-kernel 崩了只死一个执行器，还能部署到远程节点。
  const novaKernel = createNovaKernelAdapter({ config, utils, getApprovals: () => skills.getApprovals(), storeV2, emitEvent: store.emitEvent });
  registerAgent('nova-kernel', (mc, p, d, t, tc, o, conv, dh, ws, au, thinking, images) =>
    novaKernel.run(mc, p, d, t, tc, o, conv, dh, ws, au, thinking, images));

  // 统一执行：查注册表，未知 type 回退默认 agent
  function dispatchRun(modelCfg, prompt, onDelta, onTool, onToolCall, onDone, convId, dangerHandler, askUserHandler, onThinking, workspace, images) {
    let type = (modelCfg && modelCfg.type) || '';
    if (type === 'devagent') type = 'nova-kernel'; // 兼容旧 models.json 里的历史类型名
    const run = AGENTS.get(type) || AGENTS.get(DEFAULT_AGENT);
    return run(modelCfg, prompt, onDelta, onTool, onToolCall, onDone, convId, dangerHandler, workspace, askUserHandler, onThinking, images);
  }

  // agent 的工作目录：统一用当前项目根（无项目时 = config.defaultProject）。
  // 之前 nova-kernel 拿的是 undefined workspace → 回退 process.cwd()（= apps/shell），
  // agent 把用户文件写进了源码目录，diff 基线也和真实工作目录不一致。
  function agentWorkDir() {
    try {
      const d = currentProjectDir();
      fs.mkdirSync(d, { recursive: true });
      return d;
    } catch { return process.cwd(); }
  }

  // ===== 执行器可用性探测 =====
  // 起因（真实事故）：会话停在 codex 上，本机根本没装 codex，用户一点发送，
  // 界面连甩「✗ codex 启动失败：spawn EPERM」×N —— 既看不懂又没出路。
  // 原则：**没装的执行器不该被点起来才报错**。探测只用 fs（probeBin），
  // 不起子进程，所以在受限环境里探测本身永远不会被沙箱拒。
  // 返回 null=可用；字符串=不可用的人话原因。
  function checkExecutor(modelCfg) {
    try {
      let type = (modelCfg && modelCfg.type) || '';
      if (type === 'devagent') type = 'nova-kernel';
      if (type === 'codex') {
        const bin = config.codexBin || 'codex';
        if (!probeBin(bin)) return `本机没有找到 codex 可执行文件，先安装 codex CLI，或在「设置 → Agent」指定绝对路径（也可设 CODEX_BIN 环境变量）`;
      } else if (type === 'hermes') {
        const bin = config.hermesBin || 'hermes';
        if (!probeBin(bin)) return `本机没有找到 hermes 可执行文件，先安装 hermes CLI，或在「设置 → Agent」指定绝对路径（也可设 HERMES_BIN 环境变量）`;
      } else if (type === 'nova-kernel') {
        const bin = process.env.NOVA_ACP_BIN || config.novaKernelBin || (process.platform === 'win32' ? 'nova-acp.exe' : 'nova-acp');
        if (!probeBin(bin)) return `本机没有找到 nova-acp（内核入口）。请在仓库根目录跑一次 npm run kernel:install`;
      } else if (type === 'dsh') {
        if (!process.env.DSH_AGENT_URL) return '未配置 DSH_AGENT_URL（dsh 执行器经宿主的 HTTP 服务接入）';
      } else if (type === 'node') {
        const nid = modelCfg.nodeId || modelCfg.model;
        if (!(nid && nodeService && typeof nodeService.isOnline === 'function' && nodeService.isOnline(nid))) {
          return `远程节点离线（${nid || '未指定节点'}），先在「设置 → 远程节点」连上它`;
        }
      }
    } catch {}
    return null;
  }

  // 全量可用性表：{ modelId: { available, reason } }。给 /api/models 附加字段用。
  // 纯对话模型（openai 等）走 HTTP，不探测本机二进制，一律视为可用。
  let _availCache = { at: 0, map: null };
  function availability() {
    if (_availCache.map && Date.now() - _availCache.at < 10000) return _availCache.map;
    const out = {};
    let list = [];
    try { list = models.listConfig(); } catch {}
    for (const m of list) {
      if (!m || !m.id) continue;
      if (!m.canAgent) { out[m.id] = { available: true, reason: '' }; continue; }
      const reason = checkExecutor(m) || '';
      out[m.id] = { available: !reason, reason };
    }
    _availCache = { at: Date.now(), map: out };
    return out;
  }

  // 第一个"真能跑"的 agent（nova-kernel 优先——它是本仓自带的执行器）。
  // 智能路由和兜底选模型用：任务不能派给没装的执行器。
  function firstAvailableAgent() {
    const av = availability();
    let list = [];
    try { list = models.listConfig(); } catch {}
    const cands = list.filter(m => m && m.canAgent && !(av[m.id] && av[m.id].available === false));
    const isKernel = m => { const t = m.type || ''; return t === 'nova-kernel' || t === 'devagent'; };
    return cands.find(isKernel) || cands[0] || null;
  }

  // ===== 群聊上下文：把会话历史注入 prompt，让每个 agent 能看到群里说了什么 =====
  function buildContext(convId, prompt) {
    let out = prompt;
    // 跨会话身份：SOUL.md（你是谁）+ USER.md（我在跟谁说话）。
    // 块从内核 identity.py 拿（identity-bridge），和对话路径逐字节相同——
    // 以前这里自己解析 md，格式和内核漂成了两种措辞。
    try {
      const identBlock = identityText({ workspace: currentProjectDir(), home: os.homedir() });
      if (identBlock) out = identBlock + '\n\n' + out;
    } catch {}
    // 跨会话记忆：用户在记忆库里存的常驻信息，随每轮注入（上限 20 条，防 prompt 膨胀）
    try {
      const mems = (store.listMemory() || []).slice(0, 20).map(m => String(m.text || '').trim()).filter(Boolean);
      if (mems.length) out = `【长期记忆】以下是用户长期保存的常驻信息，请始终遵守：\n${mems.map(t => '- ' + t.slice(0, 300)).join('\n')}\n\n${out}`;
    } catch {}
    const c = store.getConversation(convId);
    if (!c || !c.messages || !c.messages.length) return out;
    const prior = c.messages.slice(0, -1); // 排除最后一条（本次用户输入，prompt 已含）
    if (!prior.length) return out;
    const hist = prior.filter(m => (m.role === 'user' || m.role === 'assistant') && m.content).slice(-20);
    if (!hist.length) return out;
    const ctx = hist.map(m => {
      const who = m.model || (m.role === 'user' ? '用户' : 'agent');
      return `【${who}】${String(m.content).slice(0, 1500)}`;
    }).join('\n\n');
    return `【群聊上下文】以下是本会话之前的对话（含其他 agent 的产出，供参考，不要复述已完成内容）：\n${ctx}\n\n【本轮你的任务】\n${out}`;
  }

  // ===== 群聊判断 prompt（三档：寒暄 / 评论 / 明确任务）=====
  function buildDiscussPrompt(prompt, round, agentName) {
    const who = agentName ? `你的名字是「${agentName}」。` : '';
    if (round === 1) {
      // 第一句：让 agent 自主判断该不该接话（微信式点名）。只有消息明显在叫它 / 只有它能处理时才回，否则明确说"无需我参与"。
      // 不再强制全员回应，否则问 codex 时 Hermes 也会抢着报到。
      return `${who}你是一个 AI agent，正在参加一个多 agent 的微信群聊。用户刚发了一句消息，群里所有成员都会收到。
请先判断这句消息是否在针对你：只有下面情况才适合你回应——
  1. 消息明确提到了你的名字、或在点你（如"xxx收到请回复"）；
  2. 消息内容只有你能处理（如点名要你执行的编码任务、专属能力）；
  3. 你确实有实质性的补充/看法，值得说一句。
判断依据：如果用户在消息里点名了其他 agent（如"codex 收到请回复""让 dsh 干这个"），那你不是被点的那个，就不要插话。
【适合回应】就自然简短地说 1-2 句。
【不适合回应】只回复这一行：——无需我参与——
绝对不要复述别人，不要强行凑话。用户消息：${prompt}`;
    }
    return `（群聊继续深入）话题：${prompt}。基于前面各位的发言，看是否还需要你补充一点有价值的内容；如果已经讲清、不需要你，就只回复：——无需我参与——`;
  }

  // ===== 判断是否为"面向全体的寒暄"：纯问候/打招呼 → 全员都应回应 =====
  function isCasualGreeting(prompt) {
    const s = String(prompt || '').replace(/[，,。.！!？?～~@\s]/g, '').toLowerCase();
    if (!s || s.length > 14) return false;            // 太长的多半夹带任务/话题，不强行全员
    if (/(帮我|请|告诉我们|查|写|做|生成|推荐|讨论|介绍|说一下|怎么)/.test(s)) return false; // 夹带任务意图 → 不算纯寒暄
    return /(大家|各位|你们|朋友|亲).{0,3}(好|早|安|嗨|哈)|^(你好|哈喽|嗨|hi|hello|大家|各位|你们好|早上好|下午好|晚上好|中午好|在吗|都在吗|都在)/i.test(s) || /(好呀|好啊|大家早|早上好|下午好|晚上好)/.test(s);
  }

  // ===== 判断一条消息是否在点名某 agent（用于决定是否强制其首句回应）=====
  // 启发式：消息里出现该 agent 的名字/ID/关键子串，或消息放疑似点名单词（@、“收到请回复”等）时仍让模型自己判。
  // 我们只在"明确是别人的活/明确点名别人"时不强制；其余情况留给模型自主判断。
  function isAddressedTo(mc, prompt) {
    try {
      const s = String(prompt || '').toLowerCase();
      const name = String(mc.name || mc.id || '').toLowerCase();
      const id = String(mc.id || '').toLowerCase();
      // 命中本 agent 的名字/ID 片段
      const self_hit = (name && s.includes(name)) || (id && s.includes(id));
      // 命中"别人"的分词：若消息点名了其它 agent，且没同时点我，则不算"点我"
      const others = { hermes: ['hermes'], codex: ['codex'], dsh: ['dsh'], openclawnode: ['openclaw', 'claw'], deepseek: ['deepseek'], minimax: ['minimax'], ollama: ['ollama', '本地'], huoshan: ['huoshan', '火山'] };
      let someoneElse = false;
      for (const [oid, oks] of Object.entries(others)) {
        if (String(mc.id || '') === oid) continue; // 自己不算别人
        if (oks.some(o => o && s.includes(o))) someoneElse = true;
      }
      if (someoneElse && !self_hit) return false; // 明确叫了别人，不是叫我
      return self_hit ? true : false; // 没点名任何人 → 不强制（留给模型自主判断）
    } catch (e) { return false; }
  }

  // ===== 协作汇总判定：消息带"最终汇总/汇总输出/整合成/收个尾"等收口意图时 =====
  // 触发后进入"全员先贡献 → 指定汇总者收口成一份最终答案"的流程，避免有的成员退回"无需我参与"、无人收口。
  function isSummarizeTask(prompt) {
    const s = String(prompt || '');
    return /(最终汇总|汇总输出|输出汇总|最终输出|收个尾|收个口|整合成|把大家|综合.*大家|由.{0,6}(汇总|整合)|(汇总|整合).{0,4}最终)/.test(s);
  }

  // 找到汇总者：优先用户点名的那个 agent（isAddressedTo 命中）；否则默认 Hermes（主汇总者）。
  function findSummarizer(execs, prompt) {
    if (!execs || !execs.length) return null;
    for (const mc of execs) { if (isAddressedTo(mc, prompt)) return mc; }
    const pref = execs.find(mc => String(mc.id || mc.name || '').toLowerCase().includes('hermes'));
    return pref || execs[0];
  }

  // ===== 运行中任务追踪（看板 + 取消） =====
  // 单个 agent 任务 / 接力 / 群聊 都会注册，前端可查询并停止
  const runningTasks = new Map(); // convId -> { cancel, info }
  function trackTask(convId, info, cancel) { runningTasks.set(convId, { cancel, info: { ...info, startedAt: Date.now(), lastActivity: Date.now() } }); }
  function touchTask(convId) { const t = runningTasks.get(convId); if (t) t.info.lastActivity = Date.now(); }
  function untrackTask(convId) { runningTasks.delete(convId); }
  function stopTask(convId) {
    // 停止 = 连排队的一起取消；否则用户点了停止，队列里的下一条还会自己跑起来
    const droppedN = clearPendingRuns(convId);
    if (droppedN) console.log('[agent] stop 一并清掉排队 ' + droppedN + ' 条');
    const t = runningTasks.get(convId);
    if (t) { try { t.cancel('⏹ 已停止'); } catch {} }
    // 兜底解锁：会话锁（runningConvs）只在 doneCb 里释放，执行器一旦没回 done
    // （适配器提前置 finished / 子进程僵死 / 回调抛异常），这个会话就永久卡在
    // 「上一条任务还没跑完」，用户点多少次停止都没用。这里给 2.5s 宽限，
    // 到期还没解锁就强制放开，宁可多一次并发也不让会话报废。
    const timer = setTimeout(() => releaseStuckConv(convId), 2500);
    timer.unref && timer.unref();
  }
  function releaseStuckConv(convId) {
    if (!convId || !runningConvs.has(convId)) return;
    console.log('[agent] stop 兜底：convId=' + convId + ' 执行器未回 done，强制解锁');
    runningConvs.delete(convId);
    untrackTask(convId);
    try {
      store.setConversationStatus(convId, 'done');
      store.appendMessage(convId, {
        role: 'assistant', content: '⏹ 已停止（执行器没有回确认，已强制解锁本会话，可直接发新消息）',
        at: Date.now(), model: 'system', mode: 'system', rc: -1,
      });
      if (typeof broadcast === 'function') {
        broadcast({ type: 'chat_msg', convId, role: 'assistant', model: 'system', mode: 'system', text: '⏹ 已停止（执行器没有回确认，已强制解锁本会话，可直接发新消息）' });
        broadcast({ type: 'done', mode: 'agent', rc: -1, elapsed: '0', convId });
      }
    } catch {}
  }
  function isRunning(convId) { return runningConvs.has(convId); }

  // ===== 看门狗：交互式任务超时无任何输出（内核冻结/网络挂死）自动收尾 =====
  // longrun/task 型任务有自己的轮次心跳与兜底，不在此管辖。
  const STALL_MS = 8 * 60 * 1000;
  const MIN = Math.round(STALL_MS / 60000);
  setInterval(() => {
    const now = Date.now();
    for (const [convId, t] of runningTasks) {
      if (t.info.type !== 'agent') continue;
      if (now - (t.info.lastActivity || t.info.startedAt) < STALL_MS) continue;
      console.log('[watchdog] convId=' + convId + ' 超过 ' + MIN + ' 分钟无任何活动，强制收尾');
      // 交给 cancel 走统一收尾（落库 + done + 通知都归 doneCb），这里不再自己补消息，
      // 否则同一 run 会出现两条「已终止」。cancel 没走通才用兜底强解。
      const note = '✗ 超过 ' + MIN + ' 分钟没有任何输出（网络或内核可能卡死），已自动终止，可直接重发任务重试。';
      let ok = false;
      // 看门狗是系统超时，不是用户点停止。显式 stopped:false，
      // 否则 completion-gate 会把超时也写成「用户主动停止」，排查时又被带沟里。
      try { t.cancel(note, { stopped: false }); ok = true; } catch {}
      if (!ok || runningConvs.has(convId)) releaseStuckConv(convId);
    }
  }, 60 * 1000).unref();
  function getRunning() {
    const now = Date.now();
    return [...runningTasks.entries()].map(([convId, t]) => ({ convId, ...t.info, elapsed: Math.round((now - t.info.startedAt) / 1000) }));
  }

  // ===== 项目改动摘要（git diff），任务结束后把改了什么发给用户 =====
  // 过滤内核内部状态文件（.nova/：longrun 报告、会话记忆等）——agent 每跑
  // 一轮都会写这些，不该当成"项目改动"反复报给用户。
  function stripQuotes(p) { return String(p || '').trim().replace(/^"|"$/g, ''); }
  function fileSig(abs) {
    try {
      const st = fs.statSync(abs);
      if (st.isDirectory()) return 'dir:' + st.mtimeMs;
      if (st.size > 2 * 1024 * 1024) return 'big:' + st.size + ':' + st.mtimeMs;
      return crypto.createHash('md5').update(fs.readFileSync(abs)).digest('hex');
    } catch { return 'gone'; }
  }
  // 当前脏文件快照：path -> { code, sig }。sig 用内容哈希，能识别"改了又改回"之外的任何变化。
  function gitSnapshot(dir) {
    try {
      const por = execSync('git status --porcelain -uall', { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString();
      const map = new Map();
      for (const line of por.split('\n')) {
        if (!line.trim()) continue;
        const code = line.slice(0, 2).trim();
        const rel = stripQuotes(line.slice(3));
        if (!rel || isInternalPath(rel)) continue;
        map.set(rel, { code, sig: fileSig(path.join(dir, rel)) });
      }
      return map;
    } catch { return null; } // 不是 git 仓库 / git 不可用
  }
  // 只报"相对 run 开始发生变化"的文件：之前是把全仓库脏文件整份报一遍，
  // 用户自己/别的工具改的东西会被算成 Nova 的改动。
  function projectDiff(projDir, baseSnap) {
    try {
      if (!baseSnap) return null;
      const now = gitSnapshot(projDir);
      if (!now) return null;
      const changed = [];
      for (const [p, v] of now) {
        const b = baseSnap.get(p);
        if (!b || b.sig !== v.sig) changed.push({ path: p, code: v.code });
      }
      const deleted = [...baseSnap.keys()].filter(p => !now.has(p));
      if (!changed.length && !deleted.length) return null; // 本次 run 没动过工作区
      const tracked = changed.filter(e => e.code !== '??').map(e => e.path);
      const untracked = changed.filter(e => e.code === '??').map(e => e.path);
      const parts = [];
      if (tracked.length) {
        const stat = execFileSync('git', ['diff', 'HEAD', '--stat', '--', ...tracked],
          { cwd: projDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
        if (stat) parts.push(stat);
      }
      if (untracked.length) parts.push('新增：' + untracked.join('、'));
      if (deleted.length) parts.push('删除：' + deleted.join('、'));
      const files = changed.length + deleted.length;
      const text = '📝 **本次改动（未提交）**（' + files + ' 个文件）'
        + (parts.length ? '\n\n' + parts.join('\n') : '\n\n建议 review 后提交');
      // 结构化清单：右侧「改动」卡片按行渲染用。只有 text 的话右栏只能贴一段 markdown，
      // 328px 宽放不下表格，等于又变回正文里那张大表。
      const list = changed.map(e => ({ path: e.path, code: e.code || 'M' }))
        .concat(deleted.map(p => ({ path: p, code: 'D' })));
      return { text, files, list };
    } catch (e) { return null; }
  }

  // 一轮跑完给正文留下一句话。
  // 过程（命令/改动）搬进右侧面板后，正文只剩模型的自然语言——而这个模型大部分
  // 时间不写自然语言，结果就是一整轮跑完正文空白，用户看不出"到底做成了没有"。
  // 这条小结是**机械统计**，不是模型编的结论：数字全部来自 runtime。
  function buildRunSummary(o) {
    const {
      elapsed, ok, reason, changed, changedList, shellCalls, fileWriteCalls, liveText,
    } = o || {};
    const bits = [];
    if (changed) bits.push('改动 ' + changed + ' 个文件');
    if (shellCalls) bits.push('执行 ' + shellCalls + ' 条命令');
    if (fileWriteCalls) bits.push('写文件 ' + fileWriteCalls + ' 次');
    const head = ok
      ? ('本轮完成' + (elapsed != null ? '（' + elapsed + 's）' : '') + (bits.length ? '：' + bits.join(' · ') : ''))
      : ('本轮未通过' + (elapsed != null ? '（' + elapsed + 's）' : '') + (reason ? '：' + String(reason).slice(0, 120) : ''));
    const lines = [head];
    if (!ok && bits.length) lines.push(bits.join(' · '));
    const list = Array.isArray(changedList) ? changedList : [];
    if (list.length) {
      const show = list.slice(0, 8).map(e => e.path);
      lines.push('改了：' + show.join('、') + (list.length > show.length ? (' 等 ' + list.length + ' 个') : ''));
    }
    if (!String(liveText || '').trim()) lines.push('（该轮没有文字说明，过程见右侧「命令」面板）');
    return lines.join('\n');
  }
  // ===== 待审批任务：id -> { ws, prompt, model, convId } =====
  const pendingApprovals = new Map();

  // ===== 审批三档：本次 / 本会话 / 永久 =====
  // 授权落到 data/approval-grants.json，重启后仍生效；每条决定都进事件流做审计。
  const GRANTS_FILE = path.join(config.dataDir, 'approval-grants.json');
  function readGrants() {
    try { const g = JSON.parse(fs.readFileSync(GRANTS_FILE, 'utf8')); return { always: g.always || [], sessions: g.sessions || {} }; }
    catch { return { always: [], sessions: {} }; }
  }
  function writeGrants(g) {
    try {
      if (!fs.existsSync(config.dataDir)) fs.mkdirSync(config.dataDir, { recursive: true });
      const tmp = GRANTS_FILE + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(g, null, 2), 'utf8');
      fs.renameSync(tmp, GRANTS_FILE);
    } catch (e) { console.error('[approval] 授权落盘失败:', e.message); }
  }
  function grantKey(info) { return String((info && (info.hit || info.args)) || '').slice(0, 200); }
  function checkGrant(convId, key) {
    if (!key) return false;
    const g = readGrants();
    if (g.always.includes(key)) return 'always';
    if (convId && (g.sessions[convId] || []).includes(key)) return 'session';
    return null;
  }
  function addGrant(convId, key, scope) {
    if (!key) return;
    const g = readGrants();
    if (scope === 'always') { if (!g.always.includes(key)) g.always.push(key); }
    else if (scope === 'session' && convId) {
      g.sessions[convId] = g.sessions[convId] || [];
      if (!g.sessions[convId].includes(key)) g.sessions[convId].push(key);
    }
    writeGrants(g);
  }
  function emitApproval(convId, info, key, decision, scope, auto) {
    try { store.emitEvent('approval', convId, {
      tool: info.tool || null, hit: key, decision, scope, auto: !!auto,
      actor: 'system', at: Date.now(),
    }); } catch {}
  }
  const APPROVAL_TIMEOUT_MS = Number(config.approvalTimeoutMs) || 10 * 60 * 1000;
  function makeApprovalHandler(ws, modelCfg, convId) {
    return info => new Promise(resolve => {
      const key = grantKey(info);
      const prior = checkGrant(convId, key);
      if (prior) { emitApproval(convId, info, key, 'allow', prior, true); resolve(true); return; }
      const aid = 'ac' + Date.now() + Math.floor(Math.random() * 999);
      const done = (v) => {
        const allow = v && typeof v === 'object' ? !!v.allow : !!v;
        const scope = v && typeof v === 'object' ? (v.scope || 'once') : 'once';
        if (allow && scope !== 'once') addGrant(convId, key, scope);
        emitApproval(convId, info, key, allow ? 'allow' : 'deny', scope, false);
        resolve(allow);
      };
      pendingApprovals.set(aid, { ws, prompt: info.args, model: modelCfg.id, convId, kind: 'command', resolve: done });
      safeSend(ws, {
        type: 'approval', id: aid, prompt: info.args, command: true, convId,
        reason: info.reason || ('命令命中危险关键词「' + info.hit + '」'),
        scopes: ['once', 'session', 'always'],
        timeoutMs: APPROVAL_TIMEOUT_MS,
      });
      setTimeout(() => {
        if (pendingApprovals.has(aid)) { pendingApprovals.delete(aid); done(false); }
      }, APPROVAL_TIMEOUT_MS);
    });
  }
  // 并发锁：同一会话同时只允许一条任务在跑，避免抢同一 codex 会话导致上下文错乱
  const runningConvs = new Set();
  // 排队语义：同一会话在跑时，新消息入队、等当前 run 收尾后自动接力，不再直接丢弃。
  // 丢弃在手机/微信上尤其致命——用户发完就锁屏，回来只看到"上一条任务还没跑完"，内容永久丢。
  // 对齐 Hermes(gateway/run_busy.py: busy-session queueing) 与 openclaw(dispatch.ts: queueAdmissionNotice)。
  const pendingRuns = new Map(); // convId -> [{ ws, modelCfg, prompt, images, enqueuedAt }]
  const MAX_PENDING_PER_CONV = 3;

  function drainPendingRuns(convId) {
    try {
      const q = pendingRuns.get(convId);
      if (!q || !q.length) { pendingRuns.delete(convId); return; }
      const next = q.shift();
      if (q.length) pendingRuns.set(convId, q); else pendingRuns.delete(convId);
      console.log('[agent] convId=' + convId + ' 接力排队中的下一条，剩余 ' + q.length + ' 条');
      setImmediate(() => {
        try { startRun(next.ws, next.modelCfg, next.prompt, convId, next.images); }
        catch (e) { console.log('[agent] 队列接力失败：' + e.message); }
      });
    } catch (e) { console.log('[agent] drainPendingRuns 出错：' + e.message); }
  }
  function clearPendingRuns(convId) {
    const q = pendingRuns.get(convId);
    if (!q || !q.length) return 0;
    pendingRuns.delete(convId);
    for (const item of q) {
      try {
        safeSend(item.ws, { type: 'done', mode: 'agent', rc: -2, elapsed: '0', convId, reason: '已取消排队' });
      } catch {}
    }
    return q.length;
  }

  // ===== ask_user 阻塞提问（内核 ask_user 工具 → 前端输入卡片）=====
  const pendingAskUsers = new Map(); // aid -> { ws, resolve }
  const ASKUSER_TIMEOUT_MS = 5 * 60 * 1000;
  function makeAskUserHandler(ws, convId) {
    return info => new Promise(resolve => {
      const aid = 'au' + Date.now() + Math.floor(Math.random() * 999);
      pendingAskUsers.set(aid, { ws, resolve });
      safeSend(ws, {
        type: 'askUser', id: aid, convId,
        question: info.question || '', options: info.options || [],
        secret: !!info.secret,
        // 凭据类弹框要带上"连哪台机器、为什么问"，否则用户只看到一个空密码框
        target: info.target || '', reason: info.reason || '',
        timeoutMs: ASKUSER_TIMEOUT_MS,
      });
      setTimeout(() => {
        if (pendingAskUsers.has(aid)) { pendingAskUsers.delete(aid); resolve(null); }
      }, ASKUSER_TIMEOUT_MS);
    });
  }

  // 外壳启动清理：上次运行被打断（重启/崩溃）的 running/waiting 会话落定状态，
  // 否则会话永远显示"运行中"、最后几条消息永远没有 rc（用户视角：说到一半没下文）
  try {
    let n = 0;
    for (const c of store.listConversations()) {
      if (c.status === 'running' || c.status === 'waiting') {
        store.setConversationStatus(c.id, 'failed');
        // 主动重启且已排队续跑的会话：马上要自动接着说，别插"中断失败"误导
        // （否则先红一条失败、再绿一条续跑，用户以为出错刷新又变好）。
        let willResume = false;
        try {
          const m = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'restart-pending.json'), 'utf8'));
          willResume = !!(m && m.convId === c.id && m.phase === 'resume_queued' && m.resumePrompt);
        } catch {}
        if (!willResume) {
          store.appendMessage(c.id, {
            role: 'assistant', model: 'system', mode: 'system', rc: -1, at: Date.now(),
            content: '⚠ 工作台重启，上次任务已中断并标记为失败。需要继续请重发消息（内核会从最近检查点续跑）。',
          });
        }
        n++;
      }
    }
    if (n) console.log('[agent] 启动清理：' + n + ' 个中断会话已标记 failed');
  } catch {}

  // ===== run 生命周期统一入账 =====
  // 一次 run（单个 agent / 接力 / 群聊）的成败是事件流的一等公民：
  // run.start 开账、run.end 结账（rc/耗时/失败原因），时间线一眼可见。
  const newRunId = () => 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function emitRun(type, convId, data) {
    try { store.emitEvent(type, convId || null, data); } catch {}
  }

  // ===== 单个 agent 任务执行（发出 start、跑 agent、落库+通知）=====
function startRun(ws, modelCfg, prompt, convId, images) {
    // 并发锁：同一会话上一条还没跑完时，新消息进队列等它收尾接力，不再直接丢弃。
    if (convId && runningConvs.has(convId)) {
      const q = pendingRuns.get(convId) || [];
      if (q.length >= MAX_PENDING_PER_CONV) {
        console.log('[agent] convId=' + convId + ' 排队已满（' + MAX_PENDING_PER_CONV + '），拒绝新消息');
        safeSend(ws, { type: 'error', text: '这条没排队：本会话已有 ' + MAX_PENDING_PER_CONV + ' 条在等，等前面的跑完再发。', convId });
        return { rejected: true, cancel() {} }; // 显式标记被拒，调度方（如 longrun）可识别重试
      }
      const item = { ws, modelCfg, prompt, images, enqueuedAt: Date.now() };
      q.push(item);
      pendingRuns.set(convId, q);
      console.log('[agent] convId=' + convId + ' 正在运行，新消息入队第 ' + q.length + ' 位');
      emitRun('run.queued', convId, { position: q.length, prompt: String(prompt || '').slice(0, 120) });
      safeSend(ws, { type: 'queued', convId, position: q.length, model: modelCfg.id });
      return {
        queued: true,
        cancel() {
          try {
            const list = pendingRuns.get(convId) || [];
            const i = list.indexOf(item);
            if (i >= 0) list.splice(i, 1);
            if (list.length) pendingRuns.set(convId, list); else pendingRuns.delete(convId);
            // 给等待方一个明确的结束信号，否则 longrun 之类的调用方会一直等 done
            safeSend(ws, { type: 'done', mode: 'agent', rc: -2, elapsed: '0', convId, reason: '已取消排队' });
          } catch {}
        },
      };
    }
    runningConvs.add(convId);
    const runId = newRunId();
    // 改动卡片基线：开跑前记一次工作区指纹，收尾时只有真的变了才报。
    // 取证目录必须跟内核实际能写到的范围一致：
    //  - 默认锁在工作区，取 agentWorkDir()（项目根，无项目时 defaultProject）；
    //  - 开了 NOVA_ALLOW_OUTSIDE_WORKSPACE 后内核能写整个仓库，取证也得放宽到
    //    仓库根，否则 apps/ 下的真实落盘会被看成「零改动」，触发 no-file-change
    //    误判，逼模型反复自证、陷入死循环。
    const diffDir = pickCheckDir({
      allowOutside: process.env.NOVA_ALLOW_OUTSIDE_WORKSPACE === '1',
      workspaceDir: agentWorkDir(),
      rootDir: config.rootDir,
    });
    const diffBase = gitSnapshot(diffDir);
    // 完成度校验的输入侧计数：只统计「成功发生」的调用（工具卡 status=done 才算），
    // 失败调用不参与判定，避免把「试着调了但被拒」也算成证据。
    let fileWriteCalls = 0;
    let shellCalls = 0;
    emitRun('run.start', convId, { runId, model: modelCfg.id, mode: 'agent', prompt: String(prompt || '').slice(0, 120) });
    // codex 走"真会话记忆"(runCodex 内部用 codex session resume 续聊)，不用静态 buildContext 拼历史
    // 其它 agent(hermes 等)仍走静态历史注入
    const sendPrompt = (modelCfg.type === 'codex') ? prompt : buildContext(convId, prompt);
    store.setConversationStatus(convId, 'running');
    safeSend(ws, { type: 'start', mode: 'agent', model: modelCfg.id, convId });
    let full = '';
    let liveText = '';
    let lastActivity = Date.now();
    let lastErr = ''; // 本次 run 最后一条错误（工具失败/异常退出），run.end 随行入账
    const flushAssistant = (code = 0, elapsed = '', note = '') => {
      const hasLiveText = !!liveText;
      const needsFailureNote = code !== 0 && !full && !note;
      if (hasLiveText || needsFailureNote || note) {
        // 用户主动停止时不要报「进程异常退出」——那不是异常，是用户按了停止。
        // 失败且没有正文时优先落**真实原因**（lastErr，如"codex 启动失败：…"）——
        // 之前这里只写「（进程异常退出，没有文本输出）」，历史记录里全是无信息量的占位符，
        // 原因只活在瞬时 tool 行里，刷新页面就丢了。
        const content = liveText
          ? (note ? liveText + '\n\n' + note : liveText)
          : (note || (code !== 0 && lastErr ? lastErr : '') || '（进程异常退出，没有文本输出）');
        store.appendMessage(convId, {
          role: 'assistant',
          content,
          at: Date.now(), model: modelCfg.id, mode: 'agent', rc: code, elapsed
        });
        liveText = '';
        safeSend(ws, { type: 'assistant_flush', convId });
      }
    };
    const doneCb = (code, elapsed, extra) => {
      runningConvs.delete(convId);
      const stopNote = (extra && extra.stopped) ? (extra.note || '⏹ 已停止') : '';
      try { clearInterval(heartbeat); } catch {}
      console.log(`[agent] doneCb model=${modelCfg.id} code=${code} elapsed=${elapsed}${stopNote ? ' stopped' : ''}`);
      try {
        untrackTask(convId);
        // ===== 完成度校验 =====
        // 在收尾之前把「模型的声称」和「工作区的真相」对一次账：有矛盾就不认完成。
        // 这一步以前完全不存在——真值只拿去展示，不参与成败判定。
        const dNow = diffBase ? projectDiff(diffDir, diffBase) : null;
        const gate = verifyCompletion({
          rc: code,
          stopped: !!stopNote,
          text: full,
          hasGit: !!diffBase,
          changedFiles: dNow ? dNow.files : 0,
          fileWriteCalls,
          shellCalls,
        });
        flushAssistant(code, elapsed, stopNote);
        const okRun = (code === 0 || !!stopNote) && gate.ok;
        if (!gate.ok) {
          console.log('[agent] 完成度校验未通过: ' + gate.code + ' — ' + gate.reason);
          try {
            store.appendMessage(convId, {
              role: 'assistant', model: 'system', mode: 'system', rc: 3, at: Date.now(), elapsed,
              // failReason 存短原因（= 实时 done 的 reason），供历史回放画成同款失败条；
              // content 保留完整说明。二者分开：刷新前后看到的原因一致，不会「内容变了」。
              failReason: gate.reason,
              content: gate.message,
            });
            safeSend(ws, { type: 'assistant_flush', convId });
          } catch {}
          emitRun('run.reject', convId, {
            runId, model: modelCfg.id, code: gate.code, reason: gate.reason,
            changedFiles: dNow ? dNow.files : 0, fileWriteCalls, shellCalls,
          });
        }
        store.setConversationStatus(convId, okRun ? 'done' : 'failed');
        emitRun('run.end', convId, {
          runId, model: modelCfg.id, mode: 'agent',
          rc: code, elapsed, ok: okRun,
          verify: { verdict: gate.verdict, code: gate.code, reason: gate.reason },
          reason: okRun ? null : (gate.ok ? (stopNote || lastErr || ('exit=' + code)) : gate.reason),
        });
        if (dNow) {
          // diffFiles 一起落库：刷新/回放时右侧「改动」卡片要能重建，不能只有一段 markdown
          store.appendMessage(convId, {
            role: 'assistant', content: dNow.text, at: Date.now(), model: modelCfg.id,
            mode: 'diff', rc: 0, diffFiles: dNow.list,
          });
          safeSend(ws, { type: 'diff', convId, files: dNow.files, list: dNow.list });
        }
        try {
          const summaryText = buildRunSummary({
            elapsed, ok: okRun, reason: gate.ok ? (stopNote || lastErr) : gate.reason,
            changed: dNow ? dNow.files : 0, changedList: dNow ? dNow.list : [],
            shellCalls, fileWriteCalls, liveText,
          });
          // 成功小结（「本轮完成（x s）：改动 N 个文件…」）不再落库也不再推送：
          // 结论应该由我自己用一句话说，而不是机器拼一行计数糊在正文末尾。
          // 失败/未通过仍然记一条，事故必须留痕。
          if (!okRun) {
            store.appendMessage(convId, {
              role: 'assistant', content: summaryText, at: Date.now(), model: modelCfg.id,
              mode: 'summary', rc: 0,
            });
            safeSend(ws, { type: 'summary', convId, text: summaryText });
          }
        } catch {}
        const notif = store.addNotification('task',
          okRun ? '任务完成' : (stopNote ? '任务已停止' : (gate.ok ? '任务失败' : '任务未通过验收')),
          String(prompt || '').slice(0, 30) + (okRun ? ' ✓' : (stopNote ? ' ⏹' : ' ✗')), convId);
        safeSend(ws, {
          type: 'done', mode: 'agent', rc: okRun ? code : 3, elapsed, convId,
          reason: okRun ? undefined : (gate.ok ? (stopNote || lastErr || undefined) : gate.reason),
        });
        console.log('[agent] doneCb sent done');
        safeSend(ws, { type: 'notify', notif });
      } catch (e) {
        console.log('[agent] doneCb ERROR: ' + e.message);
        try { safeSend(ws, { type: 'done', mode: 'agent', rc: code, elapsed, convId }); } catch {}
      } finally {
        // 无论成功还是异常收尾，都要把排队中的下一条接力跑起来，否则队列永久卡住
        drainPendingRuns(convId);
      }
    };
    const toolCb = tool => {
      touchTask(convId);
      lastActivity = Date.now();
      const s = String(tool);
      if (s.startsWith('__plan__')) {
        // update_plan 清单快照：推前端卡片渲染，不进 runLog / 不显示原始行。
        // 同时落库到会话元数据：计划是「这段对话做到哪了」，刷新/切回会话都得还在，
        // 不能只活在这一轮的内存里。
        let steps = null;
        try { steps = JSON.parse(s.slice(8)); } catch {}
        if (Array.isArray(steps)) {
          try { store.setConversationMeta(convId, { plan: steps }); } catch {}
          try { safeSend(ws, { type: 'planUpdate', convId, steps }); } catch {}
        }
        return;
      }
      if (s.startsWith('✗') || s.startsWith('⚠')) lastErr = s.slice(0, 300); // 记录失败原因，run.end / done 消息随行
      store.appendRunLog(convId, { at: Date.now(), kind: 'tool', text: s.slice(0, 300) }); console.log('[tool]', s.slice(0, 200)); safeSend(ws, { type: 'tool', text: tool, convId });
    };
    const toolCallCb = tc => {
      touchTask(convId);
      lastActivity = Date.now();
      if (!tc || !tc.id) tc = Object.assign({}, tc, { id: 'tc_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) });
      const isEnd = tc.status && tc.status !== 'running';
      // 完成度校验计数：只认「工具真的成功跑完」的那次回填。
      if (isEnd && tc.status !== 'error' && !tc.isError) {
        const kind = classifyTool(tc.tool);
        if (kind === 'write') fileWriteCalls++;
        else if (kind === 'shell') shellCalls++;
      }
      if (liveText) {
        store.appendMessage(convId, { role: 'assistant', content: liveText, at: Date.now(), model: modelCfg.id, mode: 'agent' });
        liveText = '';
        safeSend(ws, { type: 'assistant_flush', convId });
      }
      // 工具"开始"才记一条调用流水；结果回填只更新卡片，不再重复记账
      if (!isEnd) store.appendRunLog(convId, { at: Date.now(), kind: 'tool_call', text: (tc.tool || '') + (tc.args ? ' ' + tc.args : '') });
      if (tc.status === 'error' || tc.isError) lastErr = ((tc.tool || '') + ' ' + String(tc.output || '')).slice(0, 300);
      store.upsertToolCall(convId, tc); // 持久化为会话消息，历史回放可恢复成卡片
      safeSend(ws, { type: 'tool_call', id: tc.id, tool: tc.tool, args: tc.args, output: tc.output || '', status: tc.status });
    };
    // 危险命令审批：命中时弹窗，用户确认返回 Promise<boolean>
    const dangerHandler = makeApprovalHandler(ws, modelCfg, convId);
    // convId 必须带上：ws-replay 只缓冲带 convId 的消息，否则断线期间流式正文全丢，
    // 重连补发也就补不回来（表现是「刷新才看到回复」的另一半原因）。
    const deltaCb = delta => { lastActivity = Date.now(); touchTask(convId); full += delta; liveText += delta; safeSend(ws, { type: 'delta', text: delta, convId }); };
    // 推理模型思考中：刷新心跳（防止看门狗误杀）+ 前端显示已思考秒数
    const thinkingCb = info => {
      lastActivity = Date.now();
      touchTask(convId);
      safeSend(ws, { type: 'thinking', convId, seconds: info && info.seconds, chars: info && info.chars });
    };
    // 静默心跳：模型排队/供应商抽风时，前端至少能看到"还在等、等了几秒"，
    // 而不是一个永远不动的"正在思考…"（用户原话："用不成"）。
    const heartbeat = setInterval(() => {
      if (!runningConvs.has(convId) || awaitingUser) return;
      const idle = Date.now() - lastActivity;
      if (idle < 3000) return;
      safeSend(ws, { type: 'thinking', convId, seconds: Math.round(idle / 1000), chars: 0, waiting: true });
    }, 2000);
    heartbeat.unref && heartbeat.unref();
    // ask_user 等待用户回答期间不算"模型卡住"，心跳先停
    let awaitingUser = false;
    const askHandler = info => {
      awaitingUser = true;
      lastActivity = Date.now();
      return makeAskUserHandler(ws, convId)(info).finally(() => {
        awaitingUser = false;
        lastActivity = Date.now();
      });
    };
    // 可用性预检：本机没装的执行器根本不去起进程。
    // 走标准失败通道（tool 行给原因 → doneCb 结账），前端只出一张失败条，
    // 而不是「spawn EPERM」天书 + 空泡 + 失败条叠一屏。
    const unavailable = checkExecutor(modelCfg);
    if (unavailable) {
      console.log('[agent] 预检拦截：' + modelCfg.id + ' 不可用 — ' + unavailable);
      toolCb('✗ ' + (modelCfg.name || modelCfg.id) + ' 当前不可用：' + unavailable);
      try { doneCb(-1, '0'); } catch {}
      return { rejected: false, cancel() {} };
    }
    // 兜底：任何适配器在**同步阶段**抛错（起进程 EPERM、参数拼错、依赖缺失……）
    // 都只能让这一个 run 失败，不能带走整个工作台进程。
    // 实测踩到过：沙箱里点一下 codex，spawn 同步抛 EPERM，服务直接退出。
    let proc;
    try {
      proc = dispatchRun(modelCfg, sendPrompt, deltaCb, toolCb, toolCallCb, doneCb, convId, dangerHandler, askHandler, thinkingCb, diffDir, images);
    } catch (e) {
      console.log('[agent] dispatchRun 同步抛错: ' + ((e && e.message) || e));
      try { doneCb(-1, '0'); } catch {}
      return { rejected: false, cancel() {} };
    }
    // opts 必须透传：watchdog 超时会传 {stopped:false}，把它当「用户主动停止」
    // 会让 run.end 的原因写错，排查时以为用户手贱点了停止。
    trackTask(convId, { model: modelCfg.id, type: 'agent', prompt: String(prompt).slice(0, 40) }, (reason, opts) => { try { proc && proc.cancel ? proc.cancel(reason, opts) : proc.kill('SIGTERM'); } catch {} });
    return proc;
  }

  // ===== 单个请求（接力/群聊内每个 agent 一次），返回 Promise =====
  function runOneRequest(ws, modelCfg, prompt, convId, mode, opts) {
    opts = opts || {};
    return new Promise(resolve => {
      let full = '';
      const delta = d => { full += d; safeSend(ws, { type: 'delta', text: d, model: modelCfg.id, mode }); };
      const tool = t => safeSend(ws, { type: 'tool', text: t });
      const toolCall = tc => {
        store.upsertToolCall(convId, tc);
        safeSend(ws, { type: 'tool_call', id: tc.id, tool: tc.tool, args: tc.args, output: tc.output || '', status: tc.status });
      };
      const done = (code, elapsed) => {
        // skip 判定：仅当回复几乎只有"无需我参与"占位符（去除占位符后无实质内容）才算 skip；
        // 若 agent 说完占位符后又接话（如"无需我参与...祝你顺利"），应保留其真实内容
        const stripped = String(full).replace(/——?\s*无需我参与\s*——?/g, '').trim();
        let skipped = mode === 'discuss' && (!stripped || stripped.length <= 2);
        if (opts.forceReply) skipped = false; // 强制回应：即使模型说无需参与也保留
        // 补充轮（silentSkip）的 skip 是正常"无补充"，不显示占位气泡（前端根据 silentSkip 处理）
        // 节点离线/失败：给明确提示，避免显示吓人的"（无输出）"
        let content = full || '（无输出）';
        if (!full && code !== 0) content = '（节点离线，未参与）';
        store.appendMessage(convId, { role: 'assistant', content, at: Date.now(), model: modelCfg.id, mode: skipped ? 'skip' : mode, rc: code, elapsed });
        if (mode === 'discuss' || mode === 'relay') safeSend(ws, { type: 'agent_done', model: modelCfg.id, rc: code, elapsed, skipped, silentSkip: !!opts.silentSkip });
        resolve({ code, full, skipped });
      };
      const dangerHandler = makeApprovalHandler(ws, modelCfg, convId);
      const p = opts.noContext ? prompt : buildContext(convId, prompt);
      // 同步抛错（起进程 EPERM、nova-acp 缺失……）只能死这一个请求：
      // Promise executor 里抛出去就是 unhandled rejection，会把整个进程带走
      try {
        dispatchRun(modelCfg, p, delta, tool, toolCall, done, convId, dangerHandler, makeAskUserHandler(ws, convId), undefined, agentWorkDir());
      } catch (e) {
        tool('✗ ' + ((e && e.message) || e));
        done(-1, '0');
      }
    });
  }

  // ===== 接力协作：依次派给多个 agent，每个基于历史+原始任务执行 =====
  function runRelay(ws, agents, prompt, convId) {
    store.setConversationStatus(convId, 'running');
    const runId = newRunId();
    emitRun('run.start', convId, { runId, model: agents.join('+'), mode: 'relay', prompt: String(prompt || '').slice(0, 120) });
    safeSend(ws, { type: 'start', mode: 'relay', agents, convId });
    const rflag = { stop: false };
    trackTask(convId, { model: agents.join('+'), type: 'relay', prompt: String(prompt).slice(0, 40) }, () => { rflag.stop = true; });
    (async () => {
      let failed = null;
      for (const a of agents) {
        if (rflag.stop) break;
        const mc = findModel(a);
        if (!mc || !mc.canAgent) continue;
        const r = await runOneRequest(ws, mc, prompt, convId, 'relay');
        if (r.code !== 0) { failed = a; break; }
      }
      untrackTask(convId);
      store.setConversationStatus(convId, failed ? 'failed' : 'done');
      emitRun('run.end', convId, { runId, model: agents.join('+'), mode: 'relay', rc: failed ? -1 : 0, ok: !failed, reason: failed ? (failed + ' 环节出错') : null });
      const notif = store.addNotification('task', failed ? '接力失败' : '接力完成', failed ? `${failed} 环节出错` : `${agents.length} 个 agent 协作完成 ✓`, convId);
      safeSend(ws, { type: 'done', mode: 'relay', rc: failed ? -1 : 0, convId, reason: failed ? (failed + ' 环节出错') : undefined });
      safeSend(ws, { type: 'notify', notif });
    })();
  }

  // ===== 群聊讨论：agent 们互相接话 =====
  const runningDiscusses = new Map(); // convId -> {stop}
  function runDiscuss(ws, agents, prompt, convId, rounds) {
    store.setConversationStatus(convId, 'running');
    const runId = newRunId();
    emitRun('run.start', convId, { runId, model: agents.join('+'), mode: 'discuss', prompt: String(prompt || '').slice(0, 120) });
    safeSend(ws, { type: 'start', mode: 'discuss', agents, rounds, convId });
    const flag = { stop: false };
    runningDiscusses.set(convId, flag);
    trackTask(convId, { model: agents.join('+'), type: 'discuss', prompt: String(prompt).slice(0, 40) }, () => { flag.stop = true; });
    (async () => {
      let spoke = 0;
      const execs = agents.map(a => { const mc = findModel(a); return (mc && mc.canAgent) ? mc : null; }).filter(Boolean);
      if (rounds <= 1) {
        // 单轮讨论
        const greet = isCasualGreeting(prompt);
        const summarizer = isSummarizeTask(prompt) ? findSummarizer(execs, prompt) : null;
        if (summarizer) {
          // ===== 协作汇总模式：全员先各自贡献，最后由指定汇总者收口成一份最终答案 =====
          const sname = summarizer.name || summarizer.id;
          let contributed = 0;
          for (const mc of execs) {
            if (flag.stop) break;
            if (mc.id === summarizer.id) continue; // 汇总者留到最后收口
            const sp = `【群聊协作】用户让大家各出一份，并指定由「${sname}」最终汇总。你作为「${mc.name || mc.id}」现在先贡献一段素材：
- 围绕用户问题给出你的实质内容（候选、角度、你拿手的一块皆可），2-4 行为宜，不用你自己整理成完整清单；
- 独立发言，简短、有你自己的味道，不要复述别人。
不要回"无需我参与"。用户消息：${prompt}`;
            await runOneRequest(ws, mc, sp, convId, 'discuss', { forceReply: true, noContext: true });
            contributed++;
          }
          if (!flag.stop) {
            const sp2 = `【群聊最终汇总】你是「${sname}」，负责把大家刚才贡献的内容整合成一份清晰的最终交付给用户（上方群聊历史可见各成员产出）。要求：综合其他成员的贡献，不要只留你自己一套，也不要照搬某一人；最终结果精炼、可直接用/可抄（用户要几注就整理成几注）；言简意赅，结尾直接给结论。用户原始要求：${prompt}`;
            await runOneRequest(ws, summarizer, sp2, convId, 'discuss', { forceReply: true });
          }
          spoke += contributed + (flag.stop ? 0 : 1);
        } else {
          // 原有单轮判断逻辑
          let sub = 1;
          for (const mc of execs) {
          if (flag.stop) break;
          let dpp, rOpts;
          if (greet) {
            // 面向全体的寒暄：每个成员都热情回应一句，不让任何人推辞
dpp = `【群聊寒暄】用户向大家问好。请以「${mc.name || mc.id}」的身份，独立地对用户说一句简短的寒暄（1 句话、像正常群里自然冒泡）。要求独立发言：不要提到或复述其他成员，不要排比式自我介绍，言简意赅、带上你自己惯常的语气和擅长点。不要说"无需我参与"。用户消息：${prompt}`;
            rOpts = { noContext: true, forceReply: true };
          } else {
            dpp = buildDiscussPrompt(prompt, 1, mc.name || mc.id);
            rOpts = sub === 1 ? { noContext: true } : {};
          }
          // 第一句（sub===1）不注入历史相关注判断；后续才注入前面发言
          let res = await runOneRequest(ws, mc, dpp, convId, 'discuss', rOpts);
          // 仅当消息确实在点名"本 agent"（或其专属能力）时，才强制首句回应；否则尊重其"无需我参与"的正确判断（避免问 codex 时 Hermes/其他人抢话）
          if (res.skipped && sub === 1 && isAddressedTo(mc, prompt)) {
            res = await runOneRequest(ws, mc,
              `这是群聊，用户明确点名要你（${mc.name || mc.id}）回应。请直接以你自己身份围绕这句话自然说一句（寒暄/看法/祝福皆可，1-2 句）。不要拒绝，不要说"无需我参与"。用户消息：${prompt}`,
              convId, 'discuss', { noContext: true, forceReply: true });
          }
          spoke++;
          sub++;
          if (res.code !== 0 && flag.stop) break;
        }
        } // 关闭协作汇总的 else
      } else {
        // 多轮讨论：顺序跑，后面的人能看到前面人的观点再接话
        const greet2 = isCasualGreeting(prompt);
        outer:
        for (let r = 1; r <= rounds; r++) {
          for (const mc of execs) {
            if (flag.stop) break outer;
            // 首轮（r===1）被点名发言，skip 则仅在"消息点名本 agent"时才强制回应；补充轮（r>1）可正常跳过，不显示占位气泡
            let dpp, opts2;
            if (r === 1 && greet2) {
dpp = `【群聊寒暄】用户向大家问好。请以「${mc.name || mc.id}」的身份，独立地对用户说一句简短的寒暄（1 句话、像正常群里自然冒泡）。要求独立发言：不要提到或复述其他成员，不要排比式自我介绍，言简意赅、带上你自己惯常的语气和擅长点。不要说"无需我参与"。用户消息：${prompt}`;
              opts2 = { noContext: true, forceReply: true };
            } else {
              dpp = buildDiscussPrompt(prompt, r, mc.name || mc.id);
              opts2 = r === 1 ? { noContext: true } : { silentSkip: true };
            }
            const res = await runOneRequest(ws, mc, dpp, convId, 'discuss', opts2);
            if (res.skipped && r === 1 && isAddressedTo(mc, prompt)) {
              await runOneRequest(ws, mc,
                `这是群聊，用户明确点名要你（${mc.name || mc.id}）回应。请直接以你自己身份围绕这句话自然说一句（寒暄/看法/祝福皆可，1-2 句）。不要拒绝，不要说"无需我参与"。用户消息：${prompt}`,
                convId, 'discuss', { noContext: true, forceReply: true });
            }
            spoke++;
            if (flag.stop) break outer;
          }
        }
      }
      runningDiscusses.delete(convId);
      untrackTask(convId);
      store.setConversationStatus(convId, 'done');
      emitRun('run.end', convId, { runId, model: agents.join('+'), mode: 'discuss', rc: 0, ok: true, spoke });
      const notif = store.addNotification('task', '群聊结束', `共 ${spoke} 次发言 ✓`, convId);
      safeSend(ws, { type: 'done', mode: 'discuss', rc: 0, convId, spoke });
      safeSend(ws, { type: 'notify', notif });
    })();
  }

  function stopDiscuss(convId) { const f = runningDiscusses.get(convId); if (f) f.stop = true; }

  return {
    runCodex, runHermes, buildContext, buildDiscussPrompt, startRun,
    runOneRequest, runRelay, runDiscuss, stopDiscuss, pendingApprovals, pendingAskUsers,
    stopTask, getRunning, isRunning, projectDiff, dispatchRun, registerAgent,
    checkExecutor, availability, firstAvailableAgent,
    approvalGrants: { list: readGrants, clear: () => writeGrants({ always: [], sessions: {} }), check: checkGrant },
  };
};
