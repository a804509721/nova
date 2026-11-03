// ============================================================
// 知行 — WebSocket 协议层
// 处理客户端的 chat / run(含auto智能路由) / relay / discuss / approval_resp / stop
// 依赖注入：factory({ config, store, models, skills, planner, agents, utils }) → { attachWss }
// ============================================================
const { WebSocketServer } = require('ws');
const http = require('http');

// dsh 前端 WebSocket 转发：把 dsh 的 /api/events.* 等升级请求转给宿主 dsh（172.18.0.1:33081），使 iframe 内嵌 dsh 能建立实时连接
function pipeUpgradeToDsh(req, socket, head) {
  try {
    const p = http.request({
      host: '172.18.0.1', port: 33081, path: req.url, method: 'GET',
      headers: { ...req.headers, host: '172.18.0.1:33081', connection: 'Upgrade', upgrade: 'websocket' }
    });
    p.on('upgrade', (res, upstream) => {
      const statusLine = 'HTTP/1.1 101 Switching Protocols\r\n';
      let hdr = '';
      if (Array.isArray(res.rawHeaders)) {
        for (let i = 0; i < res.rawHeaders.length; i += 2) hdr += res.rawHeaders[i] + ': ' + res.rawHeaders[i + 1] + '\r\n';
      }
      socket.write(statusLine + hdr + '\r\n');
      if (head && head.length) upstream.write(head);
      // 双向裸 socket 转发
      socket.on('data', d => { try { upstream.write(d); } catch {} });
      upstream.on('data', d => { try { socket.write(d); } catch {} });
      socket.on('close', () => { try { upstream.destroy(); } catch {} });
      upstream.on('close', () => { try { socket.destroy(); } catch {} });
    });
    p.on('error', () => { try { socket.destroy(); } catch {} });
    p.end();
  } catch (e) { try { socket.destroy(); } catch {} }
}

module.exports = function createWsHandler({ config, store, models, skills, planner, agents, tasks, llm, utils, terminal, orchestrator }) {
  const { safeSend, findDanger, readJson } = utils;
  const findModel = models.findModel;
  // 默认编排大脑：优先找可对话的便宜模型作拆解/汇总大脑
  function findDefaultBrain() {
    for (const id of ['deepseek', 'minimax', 'huoshan', 'codex']) {
      const m = findModel(id);
      if (m && (m.canChat || m.canAgent)) return m.id;
    }
    const anyChat = models.listPublic().find(m => m.canChat);
    return anyChat ? anyChat.id : '';
  }
  const wss = new WebSocketServer({ noServer: true });

  // 后台任务服务广播：向所有在线客户端推送一条消息
  const broadcast = obj => { wss.clients.forEach(ws => { try { safeSend(ws, obj); } catch {} }); };

  // 把 WS 升级逻辑挂到 HTTP server 上
  function attachWss(server) {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://x');
      // dsh 前端 WS（/api/events.* 等绝对路径）→ 透明转发宿主 dsh，让 iframe 内嵌 dsh 能建立实时连接
      if (url.pathname.startsWith('/api/events.')) { pipeUpgradeToDsh(req, socket, head); return; }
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
        try {
          await llm.streamOpenAIChat(modelCfg, messages, delta => { full += delta; safeSend(ws, { type: 'delta', text: delta }); });
          if (convId) store.appendMessage(convId, { role: 'assistant', content: full, at: Date.now(), model: modelCfg.id });
          store.setConversationStatus(convId, 'done');
          safeSend(ws, { type: 'done', mode: 'chat', model: modelCfg.id, elapsed: '0' });
        } catch (e) {
          store.setConversationStatus(convId, 'failed');
          safeSend(ws, { type: 'error', text: '模型调用失败: ' + e.message });
          safeSend(ws, { type: 'done', mode: 'chat', elapsed: '0' });
        }
      } else if (msg.type === 'run') {
        // 指挥 agent 干活（codex/hermes）；auto=true 时知行自主规划+智能路由
        const rawPrompt = (msg.prompt || '').trim();
        if (!rawPrompt) return;
        let modelCfg = findModel(msg.model) || findModel('codex');
        // 智能路由：知行读任务，自己判断该派给谁
        if (msg.auto) {
          const route = planner.routeTask(rawPrompt) || await planner.classifyTask(rawPrompt);
          const t = findModel(route.doer);
          if (t && t.canChat) modelCfg = t;
          safeSend(ws, { type: 'plan', text: `🤖 知行判断：${route.kind} → 交给 ${modelCfg.name}`, convId: msg.convId || null });
          // 路由到纯对话模型（deepseek/minimax/ollama）→ 走对话流程，不走 agent
          if (!modelCfg.canAgent) {
            const cid = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
            agents.stopDiscuss(cid);
            store.appendMessage(cid, { role: 'user', content: rawPrompt, at: Date.now(), model: modelCfg.id });
            store.setConversationStatus(cid, 'running');
            safeSend(ws, { type: 'start', mode: 'chat', model: modelCfg.id, convId: cid });
            let full = '';
            try {
              await llm.streamOpenAIChat(modelCfg, [{ role: 'user', content: rawPrompt }], d => { full += d; safeSend(ws, { type: 'delta', text: d }); });
              store.appendMessage(cid, { role: 'assistant', content: full, at: Date.now(), model: modelCfg.id });
              store.setConversationStatus(cid, 'done');
              safeSend(ws, { type: 'done', mode: 'chat', model: modelCfg.id, elapsed: '0' });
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
        const prompt = execPrompt;
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        agents.stopDiscuss(convId);
        store.appendMessage(convId, { role: 'user', content: rawPrompt, at: Date.now(), model: modelCfg.id, mode: 'agent' });
        // 审批：基于用户原始输入(rawPrompt)检测，弹窗展示也显示原始输入，避免 skill 定义误报
        const appr = skills.getApprovals();
        if (appr.enabled && appr.requireConfirm) {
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
        // 编排内容：用户给大目标，知行大脑拆解成步骤，派多个 agent 依次执行后汇总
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
      } else if (msg.type === 'approval_resp') {
        const p = agents.pendingApprovals.get(msg.id);
        if (!p) return;
        agents.pendingApprovals.delete(msg.id);
        // 命令级审批（SIGSTOP 拦截的 codex 命令）：调用 resolve 继续/终止
        if (p.kind === 'command' && typeof p.resolve === 'function') {
          p.resolve(!!msg.allow);
          if (!msg.allow) {
            store.appendMessage(p.convId, { role: 'assistant', content: '（已拒绝执行命令：' + String(p.prompt || '').slice(0, 80) + '）', at: Date.now(), model: p.model, mode: 'agent', rc: -2, elapsed: '0' });
          }
          return;
        }
        const modelCfg = findModel(p.model) || findModel('codex');
        if (msg.allow) {
          proc = agents.startRun(p.ws, modelCfg, p.prompt, p.convId);
        } else {
          store.setConversationStatus(p.convId, 'done');
          store.appendMessage(p.convId, { role: 'assistant', content: '（已拒绝执行）', at: Date.now(), model: p.model, mode: 'agent', rc: -2, elapsed: '0' });
          safeSend(p.ws, { type: 'done', mode: 'agent', rc: -2, elapsed: '0' });
        }
        return;
      } else if (msg.type === 'task') {
        // 提交后台任务：入队即返回，后台常驻执行器执行，断网/切后台不丢
        const modelCfg = findModel(msg.model) || findModel('codex');
        if (!modelCfg) { safeSend(ws, { type: 'error', text: '模型不存在' }); return; }
        const prompt = (msg.prompt || '').trim();
        if (!prompt) return;
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        store.appendMessage(convId, { role: 'user', content: prompt, at: Date.now(), model: modelCfg.id, mode: 'task' });
        const task = tasks.enqueue({ model: modelCfg.id, prompt, convId });
        safeSend(ws, { type: 'task_queued', task });
        return;
      } else if (msg.type === 'stop') {
        if (msg.convId) agents.stopTask(msg.convId); else killProc();
        safeSend(ws, { type: 'error', text: '已停止' });
        safeSend(ws, { type: 'done', mode: 'agent', rc: -1, elapsed: '0' });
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

  return { attachWss, wss, broadcast };
};