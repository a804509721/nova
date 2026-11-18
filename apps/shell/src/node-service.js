// ============================================================
// Nova — 远程 Agent 节点服务（路线B：分布式）
// 让 Nova 能指挥分布在不同机器上的 agent 节点。
// 节点通过 WebSocket 连回 Nova（/node-ws），Nova 派发任务、
// 接收每条流式输出（delta/tool/done），与本地 spawn 无缝统一。
//
// 节点约定协议（节点 -> Nova）：
//   {type:'register', node:{id,name,kind,models:[{id,name,type}]}}
//   {type:'delta', taskId, text}
//   {type:'tool',  taskId, text}
//   {type:'done',  taskId, rc, elapsed}
//   {type:'pong'}
// Nova -> 节点：
//   {type:'run', taskId, prompt, model}
//   {type:'cancel', taskId}
//   {type:'ping'}
//   {type:'registered', nodeId}
// ============================================================
const { WebSocketServer } = require('ws');

module.exports = function createNodeService({ config, store, models, utils }) {
  const nodes = new Map();   // nodeId -> { ws, name, kind, models:[...], online, connectedAt, latency }
  const tasks = new Map();   // taskId -> { nodeId, callbacks:{onDelta,onTool,onDone,onError} }

  // ===== 挂载节点 WS 到 http server（/node-ws 路径）=====
  function attach(server) {
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch { url = null; }
      if (!url || url.pathname !== config.nodeWsPath) return; // 非节点路径，交给其它处理器
      // 节点鉴权（fail-closed）：
      // ① config.nodeToken 为空 = 未配置独立节点令牌 → 一律拒绝。以前空值会
      //    短路放行，或回落到主令牌，两种都不对：前者无鉴权，后者把主钥匙外借。
      // ② token 必须严格等于 nodeToken，必须是独立于网页主令牌的另一把。
      const token = url.searchParams.get('token') || '';
      if (!config.nodeToken || token !== config.nodeToken) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    });
    wss.on('connection', ws => {
      ws.isNode = false;
      ws.nodeId = null;
      ws.on('message', data => {
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'register') handleRegister(ws, msg);
        else if (msg.type === 'delta') handleDelta(msg);
        else if (msg.type === 'tool') handleTool(msg);
    else if (msg.type === 'tool_call') handleToolCall(msg);
        else if (msg.type === 'done') handleDone(msg);
        else if (msg.type === 'pong') handlePong(ws, msg);
      });
      ws.on('close', () => handleNodeClose(ws));
      ws.on('error', () => handleNodeClose(ws));
    });
    return wss;
  }

  function handleRegister(ws, msg) {
    const info = msg.node || {};
    if (!info.id) { try { ws.send(JSON.stringify({ type: 'error', text: '节点缺少 id' })); } catch {} return; }
    const prev = nodes.get(info.id);
    if (prev && prev.ws !== ws) { try { prev.ws.close(); } catch {} }
    ws.isNode = true;
    ws.nodeId = info.id;
    nodes.set(info.id, {
      ws, nodeId: info.id, name: info.name || info.id, kind: info.kind || 'agent',
      models: info.models || [], online: true, connectedAt: Date.now(), latency: null,
    });
    console.log(`[node] 节点注册: ${info.id} (${info.name || ''}) models=${(info.models || []).map(m => m.id).join(',')}`);
    try { ws.send(JSON.stringify({ type: 'registered', nodeId: info.id })); } catch {}
  }

  function handleNodeClose(ws) {
    if (!ws.isNode || !ws.nodeId) return;
    const n = nodes.get(ws.nodeId);
    if (n && n.ws === ws) {
      nodes.delete(ws.nodeId);
      console.log(`[node] 节点离线: ${ws.nodeId}`);
    }
    // 取消该节点的进行中任务
    for (const [tid, t] of [...tasks]) {
      if (t.nodeId === ws.nodeId) {
        tasks.delete(tid);
        try { t.callbacks.onError('节点离线，任务中断'); } catch {}
      }
    }
  }

  // ===== 延迟测量：定期 ping，记录 RTT =====
  function handlePong(ws, msg) {
    if (!ws.isNode || !ws.nodeId) return;
    const n = nodes.get(ws.nodeId);
    if (!n || n.ws !== ws) return;
    const t0 = ws._pingT0;
    if (t0) n.latency = Date.now() - t0;
    else n.latency = null;
  }

  function startPing() {
    setInterval(() => {
      for (const [id, n] of nodes) {
        if (!n.online || !n.ws) continue;
        if (n.ws.readyState !== 1) { handleNodeClose(n.ws); continue; }
        try {
          n.ws._pingT0 = Date.now();
          n.ws.send(JSON.stringify({ type: 'ping' }));
        } catch { handleNodeClose(n.ws); }
      }
    }, 5000);
  }
  startPing();

  // ===== 派发任务到远程节点 =====
  function runOnNode(nodeId, prompt, modelCfg, callbacks) {
    const node = nodes.get(nodeId);
    if (!node || !node.online) {
      try { callbacks.onError('节点离线或不存在: ' + nodeId); } catch {}
      return { cancel() {}, nodeId };
    }
    const taskId = 't' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    tasks.set(taskId, { nodeId, callbacks });
    try {
      // model 要发「节点端认识的 agent id」（codex/hermes/openclaw），不是控制中心的模型 id。
      // 之前发 modelCfg.id（如 verify-node / openclawnode），节点端 find 不到就兜底到第一个
      // agent（hermes），本机没装 hermes 时用户只看到 ENOENT 天书。
      const nodeAgent = (modelCfg && (modelCfg.model || modelCfg.agent)) || 'hermes';
      node.ws.send(JSON.stringify({ type: 'run', taskId, prompt, model: nodeAgent }));
      console.log(`[node] 派发任务 ${taskId} → ${nodeId}`);
    } catch (e) {
      tasks.delete(taskId);
      try { callbacks.onError('派发失败: ' + e.message); } catch {}
      return { cancel() {}, nodeId };
    }
    return {
      cancel() { const nn = nodes.get(nodeId); try { nn && nn.ws.send(JSON.stringify({ type: 'cancel', taskId })); } catch {} },
      nodeId,
    };
  }

  function handleDelta(msg) { const t = tasks.get(msg.taskId); if (t) { try { t.callbacks.onDelta(msg.text); } catch {} } }
  function handleTool(msg) { const t = tasks.get(msg.taskId); if (t) { try { t.callbacks.onTool(msg.text); } catch {} } }
  // 结构化工具卡：节点把 hermes/codex 的事件映射成 tool_call 发过来，
  // 控制中心据此渲染「执行中 / 完成 / 失败」卡片，而不是一行滚动日志。
  function handleToolCall(msg) {
    const t = tasks.get(msg.taskId);
    if (!t) return;
    const cb = t.callbacks || {};
    if (typeof cb.onToolCall === 'function') {
      try { cb.onToolCall(msg.payload || {}); } catch {}
    }
  }
  function handleDone(msg) {
    const t = tasks.get(msg.taskId);
    console.log(`[node] 收到节点完成: taskId=${msg.taskId} rc=${msg.rc} found=${!!t}`);
    if (t) {
      tasks.delete(msg.taskId);
      try { t.callbacks.onDone(msg.rc, msg.elapsed); } catch {}
    }
  }

  // ===== 查询接口 =====
  function listNodes() {
    return [...nodes.values()].map(n => ({ id: n.nodeId, name: n.name, kind: n.kind, models: n.models, online: n.online, latency: n.latency }));
  }
  function isOnline(nodeId) { const n = nodes.get(nodeId); return !!(n && n.online); }
  function countNodes() { return nodes.size; }

  return { attach, runOnNode, listNodes, isOnline, countNodes };
};