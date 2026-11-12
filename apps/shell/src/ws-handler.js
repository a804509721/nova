// ============================================================
// Nova — WebSocket 协议层
// 处理客户端的 chat / run(含auto智能路由) / relay / discuss / approval_resp / stop
// 依赖注入：factory({ config, store, models, skills, planner, agents, utils }) → { attachWss }
// 外挂服务 WS 升级转发已插件化（plugins/proxies 的 handleUpgrade，经 setPlugins 注入）
// ============================================================
const { WebSocketServer } = require('ws');
const { withPersona } = require('./persona');
const { createToolMarkupStripper } = require('./tool-markup-filter');

// 纯对话模式下模型输出了工具调用标记时的兜底说明。
// 宁可说清楚"需要 Agent"，也不要给用户看一串特殊 token。
const NEED_AGENT_HINT =
  '（这条任务需要在本机执行命令/读文件，纯对话模式没有工具权限。'
  + '把模型切到「Nova 内核」或任何 Agent，我就能直接查。）';

module.exports = function createWsHandler({ config, store, models, skills, planner, agents, llm, utils, terminal, orchestrator, availability }) {
  const { safeSend, findDanger, readJson } = utils;
  const findModel = models.findModel;
  // auto 路由去重：convId -> 上次路由签名（同会话同路由不再重复发 plan 胶囊）
  const _lastPlan = new Map();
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

      // 插件优先：插件接管的消息类型（如 tasks 的 'task'）由插件处理
      if (pluginsHub && pluginsHub.handleWs(msg, ws)) return;

      if (msg.type === 'chat') {
        // 直接调用模型对话（非 agent）
        const modelCfg = findModel(msg.model);
        if (!modelCfg || !modelCfg.canChat) { safeSend(ws, { type: 'error', text: '模型不可对话' }); return; }
        const convId0 = msg.convId || null;
        const messages = (msg.messages || [{ role: 'user', content: msg.prompt }]);
        // 自动创建会话：无 convId 时创建新的，保证消息落库（历史不丢）
        let convId = convId0;
        if (!convId) { const c = store.createConversation(); convId = c.id; }
        agents.stopDiscuss(convId);
        store.appendMessage(convId, { role: 'user', content: messages[messages.length - 1].content, at: Date.now(), model: modelCfg.id });
        store.setConversationStatus(convId, 'running');
        safeSend(ws, { type: 'start', mode: 'chat', model: modelCfg.id, convId });
        let full = '';
        let used = null;
        // 纯对话没有 tools，但模型可能仍按 agent 习惯吐特殊 token
        // （<｜tool▁calls｜>…）。整段吞掉，别让用户看到乱码。
        const stripper = createToolMarkupStripper();
        try {
          // 纯对话也要有"你是谁"：不注入 system 的话，模型按训练身份回答
          // 「我是 DeepSeek…」，Nova 的人设当场消失（用户实测反馈）。
          const chatMsgs = withPersona(messages, { config, store });
          await llm.streamOpenAIChat(modelCfg, chatMsgs, delta => {
            const clean = stripper.push(delta);
            if (!clean) return;
            full += clean;
            safeSend(ws, { type: 'delta', text: clean });
          }, rec => { used = recordUsage(convId, modelCfg, rec); });
          const tail = stripper.end();
          if (tail) { full += tail; safeSend(ws, { type: 'delta', text: tail }); }
          // 全是工具标记、正文一个字没有 → 说清楚"要 Agent"，别给空回答
          if (stripper.hadMarkup && !full.trim()) {
            full = NEED_AGENT_HINT;
            safeSend(ws, { type: 'delta', text: full });
          }
          if (convId) store.appendMessage(convId, { role: 'assistant', content: full, at: Date.now(), model: modelCfg.id });
          store.setConversationStatus(convId, 'done');
          safeSend(ws, { type: 'done', mode: 'chat', model: modelCfg.id, elapsed: '0', usage: used });
        } catch (e) {
          store.setConversationStatus(convId, 'failed');
          safeSend(ws, { type: 'error', text: '模型调用失败: ' + e.message });
          safeSend(ws, { type: 'done', mode: 'chat', elapsed: '0' });
        }
      } else if (msg.type === 'run') {
        // 指挥 agent 干活（codex/hermes）；auto=true 时 Nova 自主规划+智能路由
        const rawPrompt = (msg.prompt || '').trim();
        if (!rawPrompt) return;
        // 兜底顺序：指定模型 → 第一个真能跑的 Agent → 第一个有凭据的对话模型。
        // 不要拿"没配 key 的模型"当兜底：那只会得到 401 + 空回答。
        let modelCfg = findModel(msg.model);
        if (!modelCfg || !hasCredentials(modelCfg)) {
          modelCfg = (agents.firstAvailableAgent && agents.firstAvailableAgent())
            || models.listPublic().map(m => findModel(m.id)).find(hasCredentials)
            || findModel('huoshan');
        }
        // 智能路由：Nova 读任务，自己判断该派给谁
        if (msg.auto) {
          const route = planner.routeTask(rawPrompt) || await planner.classifyTask(rawPrompt);
          const t = findModel(route.doer);
          // 必须是 canChat **或** canAgent：Agent 通道（nova-kernel / codex / hermes）
          // 的 canChat 是 false，只认 canChat 会把路由结果直接丢掉，
          // 回退到默认的对话模型（实测：判对了"本机信息→Agent"，却交给没 key 的模型答了空串）。
          if (t && (t.canChat || t.canAgent)) modelCfg = t;
          // 路由不能派给本机没装的执行器（否则用户看到的是启动失败刷屏）。
          // 命中不可用 agent → 明示一句"为什么换人"，然后换第一个真能跑的；
          // 一个能跑的 Agent 都没有 → 降级到对话模型纯文本回答（不能改文件，
          // 但"智能路由点了没反应/只会报错"更糟）。
          try {
            if (modelCfg && modelCfg.canAgent && agents.checkExecutor) {
              const why = agents.checkExecutor(modelCfg);
              if (why) {
                const alt = agents.firstAvailableAgent && agents.firstAvailableAgent();
                if (alt) {
                  safeSend(ws, { type: 'plan', text: `⚠ ${modelCfg.name || modelCfg.id} 当前不可用（${why}），改派 ${alt.name || alt.id}`, convId: msg.convId || null });
                  modelCfg = alt;
                } else {
                  const chat = findModel('deepseek') || findModel('qwen38max') || findModel('minimax');
                  if (chat && chat.canChat) {
                    safeSend(ws, { type: 'plan', text: `⚠ ${modelCfg.name || modelCfg.id} 当前不可用（${why}），且本机没有可用 Agent，改由 ${chat.name || chat.id} 以纯对话回答（不能改文件/执行命令）`, convId: msg.convId || null });
                    modelCfg = chat;
                  } else {
                    safeSend(ws, { type: 'plan', text: `⚠ ${modelCfg.name || modelCfg.id} 当前不可用（${why}），且本机没有其它可用 Agent`, convId: msg.convId || null });
                  }
                }
              }
            }
          } catch {}
          // 路由结果去重：同一会话连续同路由不再刷「Nova 判断」胶囊（每条都发太吵）
          const routeSig = route.kind + '→' + modelCfg.id;
          if (!msg.convId || _lastPlan.get(msg.convId) !== routeSig) {
            if (msg.convId) _lastPlan.set(msg.convId, routeSig);
            safeSend(ws, { type: 'plan', text: `🤖 Nova 判断：${route.kind} → 交给 ${modelCfg.name}`, convId: msg.convId || null });
          }
          // 路由到纯对话模型（deepseek/minimax/ollama）→ 走对话流程，不走 agent
          if (!modelCfg.canAgent) {
            const cid = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
            agents.stopDiscuss(cid);
            store.appendMessage(cid, { role: 'user', content: rawPrompt, at: Date.now(), model: modelCfg.id });
            store.setConversationStatus(cid, 'running');
            safeSend(ws, { type: 'start', mode: 'chat', model: modelCfg.id, convId: cid });
            let full = '';
            let usedR = null;
            const stripper = createToolMarkupStripper();
            try {
              // 智能路由降级到对话模型时同样要带人设，否则"自动路由"答出来的是
              // 底层模型的自我介绍（实测：路由到 DeepSeek 就自称 DeepSeek）
              await llm.streamOpenAIChat(modelCfg, withPersona([{ role: 'user', content: rawPrompt }], { config, store }),
                d => {
                  const clean = stripper.push(d);
                  if (!clean) return;
                  full += clean;
                  safeSend(ws, { type: 'delta', text: clean });
                },
                rec => { usedR = recordUsage(cid, modelCfg, rec); });
              const tail = stripper.end();
              if (tail) { full += tail; safeSend(ws, { type: 'delta', text: tail }); }
              if (stripper.hadMarkup && !full.trim()) {
                full = NEED_AGENT_HINT;
                safeSend(ws, { type: 'delta', text: full });
              }
              store.appendMessage(cid, { role: 'assistant', content: full, at: Date.now(), model: modelCfg.id });
              store.setConversationStatus(cid, 'done');
              safeSend(ws, { type: 'done', mode: 'chat', model: modelCfg.id, elapsed: '0', usage: usedR });
            } catch (e) {
              store.setConversationStatus(cid, 'failed');
              safeSend(ws, { type: 'error', text: '模型调用失败: ' + e.message });
              safeSend(ws, { type: 'done', mode: 'chat', elapsed: '0' });
            }
            return;
          }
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