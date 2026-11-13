// ============================================================
// Nova — WebSocket 协议层
// 处理客户端的 run(含 auto 自动挑选执行器) / relay / discuss / approval_resp / stop
// 依赖注入：factory({ config, store, models, skills, planner, agents, utils }) → { attachWss }
// 外挂服务 WS 升级转发已插件化（plugins/proxies 的 handleUpgrade，经 setPlugins 注入）
//
// 单模式：Nova 只有 agent 一条执行路径。老客户端发来的 type:'chat' 在消息入口
// 归一化成 run；纯对话模型只作推理后端 / 对外 OpenAI 兼容网关的模型，不再能从
// 对话界面单独接单，也不会再把"路由自述胶囊"当一条消息发给用户。
// ============================================================
const { WebSocketServer } = require('ws');

module.exports = function createWsHandler({ config, store, models, skills, planner, agents, llm, utils, terminal, orchestrator, availability }) {
  const { safeSend, findDanger, readJson } = utils;
  const findModel = models.findModel;
  let pluginsHub = null; // 插件加载器（index.js 里 setPlugins 注入），WS 消息先给插件试
  // 模型是否真的能用：apiKey 全空时调下去只会换来 401 刷屏
  // （实测：没配 key 的"火山"被当兜底，日志里连续两条渠道失败）。
  function hasCredentials(m) {
    if (!m) return false;
    if (m.type && m.type !== 'openai') return true; // Agent 通道靠本机进程/远程节点，不需要 key
    if (m.apiKey) return true;
    return Array.isArray(m.channels) && m.channels.some(c => c && c.apiKey);
  }

  // 默认编排大脑：优先找"能真的调通"的便宜模型作拆解/汇总大脑
  function findDefaultBrain() {
    for (const id of ['huoshan', 'deepseek', 'minimax', 'codex']) {
      const m = findModel(id);
      if (m && (m.canChat || m.canAgent) && hasCredentials(m)) return m.id;
    }
    const anyChat = models.listPublic().find(m => m.canChat && hasCredentials(findModel(m.id)));
    return anyChat ? anyChat.id : '';
  }
  const wss = new WebSocketServer({ noServer: true });

  // 把一次 chat 的用量写进事件流（UI 用量的唯一事实源），并回传给前端展示
  function recordUsage(convId, modelCfg, rec) {
    if (!rec) return null;
    const inT = Number(rec.inTokens) || 0;
    const outT = Number(rec.outTokens) || 0;
    const u = {
      inTokens: inT,
      outTokens: outT,
      totalTokens: inT + outT,
      cost: Number(rec.cost) || 0,
      latencyMs: Number(rec.latency) || 0,
      model: rec.model || modelCfg.model || modelCfg.id,
      source: rec.usageSource || 'approx',
      estimated: !!rec.estimated,
      runId: null,
    };
    try { store.emitEvent('usage', convId || null, u); } catch {}
    return u;
  }

  // 后台任务服务广播：向所有在线客户端推送一条消息
  const broadcast = obj => { wss.clients.forEach(ws => { try { safeSend(ws, obj); } catch {} }); };

  // 把 WS 升级逻辑挂到 HTTP server 上
  function attachWss(server) {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://x');
      // 插件优先：外挂反代的 WS 升级（如 dsh 的 /api/events.*）由 proxies 插件转发
      if (pluginsHub && pluginsHub.handleUpgrade(req, socket, head, url.pathname)) return;
      if (url.pathname !== '/ws') return; // 非前端 WS（如 /node-ws 节点连接），交给其它处理器
      const token = url.searchParams.get('token');
      if (token !== config.authToken) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    });
  }

  wss.on('connection', ws => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    let proc = null;
    const killProc = () => { if (proc) { try { proc.kill('SIGTERM'); } catch {} proc = null; } };

    ws.on('message', async raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.type === 'ping') { safeSend(ws, { type: 'pong' }); return; }

      // 协议兼容：老客户端 / 外部脚本仍可能发 type:'chat'。
      // 单模式下没有第二条执行路径，这里把消息形状归一化成 run：
      // 多模态 messages 取最后一条的纯文本部分，图片仍按附件走（见前端）。
      // msg.model 若指向纯对话模型，run 分支的兜底会忽略它改挑执行器。
      if (msg.type === 'chat') {
        const last = Array.isArray(msg.messages) ? msg.messages[msg.messages.length - 1] : null;
        let text = msg.prompt || '';
        if (last) {
          if (typeof last.content === 'string') text = last.content;
          else if (Array.isArray(last.content)) text = (last.content.find(c => c && c.type === 'text') || {}).text || text;
        }
        msg = { ...msg, type: 'run', prompt: String(text || '').trim() };
      }
      if (msg.type === 'run') {

        // 指挥 agent 干活（codex/hermes）；auto=true 时 Nova 自主规划+智能路由
        const rawPrompt = (msg.prompt || '').trim();
        if (!rawPrompt) return;
        // 兜底顺序：指定的可用执行器 → 第一个真能跑的 Agent → 仓库自带内核。
        // 单模式下纯对话模型不再参与兜底：那只会得到一段没有工具、也读不到
        // 仓库上下文的空回答。找不到执行器就明说，不静默降级。
        let modelCfg = findModel(msg.model);
        if (!modelCfg || !modelCfg.canAgent || !hasCredentials(modelCfg)) {
          modelCfg = (agents.firstAvailableAgent && agents.firstAvailableAgent())
            || models.listPublic().map(m => findModel(m.id)).find(m => m && m.canAgent && hasCredentials(m))
            || findModel('nova-kernel');
        }
        if (!modelCfg || !modelCfg.canAgent) {
          safeSend(ws, { type: 'error', text: '本机没有可用的 Agent 执行器，请到「模型与执行器」里检查配置' });
          return;
        }
        // 自动挑选执行器：Nova 读任务，只在执行器之间判断该派给谁
        if (msg.auto) {
          const route = planner.routeTask(rawPrompt) || await planner.classifyTask(rawPrompt);
          const t = findModel(route.doer);
          // planner 只返回执行器；这里再验一次 canAgent，防止外部注入的 planner 越界
          if (t && t.canAgent) modelCfg = t;
          // 路由不能派给本机没装的执行器（否则用户看到的是启动失败刷屏）。
          // 命中不可用 agent → 明示一句"为什么换人"，然后换第一个真能跑的；
          // 一个能跑的 Agent 都没有 → 明确报错，不再降级到纯对话。
          try {
            if (modelCfg && modelCfg.canAgent && agents.checkExecutor) {
              const why = agents.checkExecutor(modelCfg);
              if (why) {
                const alt = agents.firstAvailableAgent && agents.firstAvailableAgent();
                if (alt) {
                  safeSend(ws, { type: 'plan', text: `⚠ ${modelCfg.name || modelCfg.id} 当前不可用（${why}），改派 ${alt.name || alt.id}`, convId: msg.convId || null });
                  modelCfg = alt;
                } else {
                  safeSend(ws, { type: 'error', text: `⚠ ${modelCfg.name || modelCfg.id} 当前不可用（${why}），且本机没有其它可用 Agent，任务未执行` });
                  return;
                }
              }
            }
          } catch {}
        }
        // Hermes 原生 skill 触发：注入技能完整定义，强制切到 hermes 走真 skill 执行
        let execPrompt = rawPrompt;
        if (msg.skill) {
          const hSkill = skills.findHermesSkill(msg.skill);
          const hModel = findModel('hermes');
          if (hSkill && hModel && hModel.canAgent) {
            execPrompt = `请加载并使用技能「${hSkill.name}」处理以下任务（技能介绍：${hSkill.desc}）。技能完整定义如下：\n\n${hSkill.content}\n\n=== 用户任务 ===\n${rawPrompt}`;
            modelCfg = hModel;
          }
        }
        if (!modelCfg || !modelCfg.canAgent) { safeSend(ws, { type: 'error', text: '该模型不能执行 agent 任务' }); return; }

        // 执行器可用性前置拦截：没装/没配就别启动。
        // 以前是照样 spawn，用户只看得到一行 `spawn /bin/sh ENOENT`，既不知道
        // 哪个执行器不可用，也不知道该改用谁 —— 手动选了 hermes 时尤其明显。
        const execId = ['codex', 'hermes', 'dsh', 'node', 'nova-kernel'].includes(modelCfg.type) ? modelCfg.type : modelCfg.id;
        if (availability) {
          const st = availability.cached(execId);
          if (st && !st.ok) {
            safeSend(ws, {
              type: 'error',
              text: `执行器「${modelCfg.name}」当前不可用：${st.reason || '未知原因'}。可改用 Nova 内核执行同类任务；若刚安装完成，等一分钟缓存过期后重试。`,
            });
            safeSend(ws, { type: 'done', mode: 'agent', model: modelCfg.id, rc: -1, elapsed: '0', convId: msg.convId || null });
            return;
          }
        }

        const prompt = execPrompt;
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        agents.stopDiscuss(convId);
        store.appendMessage(convId, { role: 'user', content: rawPrompt, at: Date.now(), model: modelCfg.id, mode: 'agent' });
        // 审批：基于用户原始输入(rawPrompt)检测，弹窗展示也显示原始输入，避免 skill 定义误报
        // 仅"仅危险操作"模式在消息级拦截；全部都要审批在工具调用级逐次拦截
        const appr = skills.getApprovals();
        if (utils.approvalMode(appr) === 'danger') {
          const hit = findDanger(rawPrompt, appr.dangerousKeywords);
          if (hit) {
            store.setConversationStatus(convId, 'waiting');
            const id = 'ap' + Date.now() + Math.floor(Math.random() * 999);
            agents.pendingApprovals.set(id, { ws, prompt, model: modelCfg.id, convId });
            safeSend(ws, { type: 'approval', id, prompt: rawPrompt, reason: '命中危险关键词「' + hit + '」' });
            // 2 分钟未确认视为拒绝
            setTimeout(() => {
              if (agents.pendingApprovals.has(id)) {
                agents.pendingApprovals.delete(id);
                store.setConversationStatus(convId, 'done');
                store.appendMessage(convId, { role: 'assistant', content: '（审批超时，任务已取消）', at: Date.now(), model: modelCfg.id, mode: 'agent', rc: -2, elapsed: '0' });
                safeSend(ws, { type: 'done', mode: 'agent', rc: -2, elapsed: '0' });
              }
            }, 120000);
            return;
          }
        }
        proc = agents.startRun(ws, modelCfg, prompt, convId);
        return;
      } else if (msg.type === 'relay') {
        // 接力协作：多个 agent 依次接力执行同一任务
        const agentsList = (msg.agents || []).filter(a => { const m = findModel(a); return m && m.canAgent; });
        if (!agentsList.length) { safeSend(ws, { type: 'error', text: '接力需要至少一个可执行 agent' }); return; }
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        store.appendMessage(convId, { role: 'user', content: msg.prompt, at: Date.now(), model: agentsList[0], mode: 'relay' });
        agents.stopDiscuss(convId);
        agents.runRelay(ws, agentsList, msg.prompt, convId);
        return;
      } else if (msg.type === 'discuss') {
        // 群聊讨论：agent 们围绕话题互相接话
        const agentsList = (msg.agents || []).filter(a => { const m = findModel(a); return m && m.canAgent; });
        if (!agentsList.length) { safeSend(ws, { type: 'error', text: '讨论需要至少一个 agent' }); return; }
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        const rounds = Math.max(1, Math.min(5, parseInt(msg.rounds) || 2));
        store.appendMessage(convId, { role: 'user', content: msg.prompt, at: Date.now(), model: agentsList[0], mode: 'discuss' });
        agents.runDiscuss(ws, agentsList, msg.prompt, convId, rounds);
        return;
      } else if (msg.type === 'orchestrate') {
        // 编排内容：用户给大目标，Nova 大脑拆解成步骤，派多个 agent 依次执行后汇总
        const brainId = msg.brain || findDefaultBrain();
        if (!findModel(brainId)) { safeSend(ws, { type: 'error', text: '大脑模型不存在' }); return; }
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        store.appendMessage(convId, { role: 'user', content: msg.prompt, at: Date.now(), model: 'orchestrate', mode: 'orchestrate' });
        agents.stopDiscuss(convId);
        orchestrator.runOrchestrate(ws, msg.prompt, convId, brainId, msg.execs);
        return;
      } else if (msg.type === 'update_group') {
        // 微信群化：会话中途增/删群成员（不重建会话）
        const convId = msg.convId;
        if (!convId || !store.getConversation(convId)) { safeSend(ws, { type: 'error', text: '会话不存在' }); return; }
        const newAgentIds = (msg.agents || []).filter(a => { const m = findModel(a); return m && m.canAgent; });
        const ok = store.setGroupMembers(convId, newAgentIds);
        if (ok) {
          // 广播给所有在线端，让大家的成员列表即时同步
          const c = store.getConversation(convId);
          broadcast({ type: 'group_members', convId, groupAgents: (c && c.groupAgents) || [], model: (c && c.model) || '' });
        }
        safeSend(ws, { type: 'group_members', convId, groupAgents: newAgentIds });
        return;
      } else if (msg.type === 'askUser_resp') {
        // ask_user 回答：把用户输入回传给挂起的 handler（resolve(null)=超时/跳过）
        const p = agents.pendingAskUsers && agents.pendingAskUsers.get(msg.id);
        if (!p) return;
        agents.pendingAskUsers.delete(msg.id);
        const ans = msg.answer == null ? null : String(msg.answer).slice(0, 4000);
        if (typeof p.resolve === 'function') p.resolve(ans);
        return;
      } else if (msg.type === 'approval_resp') {
        const p = agents.pendingApprovals.get(msg.id);
        if (!p) return;
        agents.pendingApprovals.delete(msg.id);
        // 命令级审批（SIGSTOP 拦截的 codex 命令）：调用 resolve 继续/终止
        if (p.kind === 'command' && typeof p.resolve === 'function') {
          p.resolve({ allow: !!msg.allow, scope: msg.scope || 'once' });
          if (!msg.allow) {
            store.appendMessage(p.convId, { role: 'assistant', content: '（已拒绝执行命令：' + String(p.prompt || '').slice(0, 80) + '）', at: Date.now(), model: p.model, mode: 'agent', rc: -2, elapsed: '0' });
          }
          return;
        }
        const modelCfg = findModel(p.model) || findModel('deepseek') || findModel('huoshan') || findModel('codex');
        if (msg.allow) {
          proc = agents.startRun(p.ws, modelCfg, p.prompt, p.convId);
        } else {
          store.setConversationStatus(p.convId, 'done');
          store.appendMessage(p.convId, { role: 'assistant', content: '（已拒绝执行）', at: Date.now(), model: p.model, mode: 'agent', rc: -2, elapsed: '0' });
          safeSend(p.ws, { type: 'done', mode: 'agent', rc: -2, elapsed: '0' });
        }
        return;
      } else if (msg.type === 'stop') {
        const stopConv = msg.convId || null;
        if (!stopConv) { killProc(); safeSend(ws, { type: 'error', text: '已停止' }); return; }
        const had = typeof agents.isRunning === 'function' ? agents.isRunning(stopConv) : true;
        agents.stopTask(stopConv);
        // 真在跑的时候，收尾（落库「⏹ 已停止」+ done 事件 + 解锁会话）统一由 doneCb 发，
        // 这里再补一条红色 ✗ 已停止只会让一次点击刷出两行红字。
        if (!had) safeSend(ws, { type: 'done', mode: 'agent', rc: 0, convId: stopConv });
      } else if (msg.type === 'running') {
        // 查询当前所有运行中的任务（看板用）
        safeSend(ws, { type: 'running_list', list: agents.getRunning() });
      } else if (msg.type === 'term_open') {
        // 打开交互式终端会话（系统 script 创建 pty）
        if (!terminal) { safeSend(ws, { type: 'error', text: '终端服务不可用' }); return; }
        const id = terminal.open(ws, { shell: msg.shell, cwd: msg.cwd });
        safeSend(ws, { type: 'term_opened', id });
      } else if (msg.type === 'term_input') {
        if (terminal) terminal.input(msg.id, msg.data);
      } else if (msg.type === 'term_close') {
        if (terminal) terminal.close(msg.id);
      }
    });
    ws.on('close', () => { killProc(); if (terminal) terminal.closeByWs(ws); });
  });

  // 服务端心跳：15s 探测一次，未回 pong 判定死连接并断开，促使客户端快速重连
  setInterval(() => {
    wss.clients.forEach(ws => {
      if (ws.isAlive === false) { try { ws.terminate(); } catch {} return; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    });
  }, 15000);

  // 插件加载器注入（index.js 在插件加载完成后调用）
  function setPlugins(hub) { pluginsHub = hub; }

  return { attachWss, wss, broadcast, setPlugins };
};