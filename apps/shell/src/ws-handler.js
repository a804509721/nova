// ============================================================
// Nova — WebSocket 协议层
// 处理客户端的 run / relay / discuss / approval_resp / stop
// 依赖注入：factory({ config, store, models, skills, planner, agents, utils }) → { attachWss }
// 外挂服务 WS 升级转发已插件化（plugins/proxies 的 handleUpgrade，经 setPlugins 注入）
//
// 单模式：Nova 只有 agent 一条执行路径。老客户端发来的 type:'chat' 在消息入口
// 归一化成 run；纯对话模型只作推理后端 / 对外 OpenAI 兼容网关的模型，不再能从
// 对话界面单独接单，也不会再把"路由自述胶囊"当一条消息发给用户。
// ============================================================
const { WebSocketServer } = require('ws');
const wsReplay = require('./ws-replay');
const fs = require('fs');
const path = require('path');
const userAudit = require('./user-audit');

// 当前只由 Nova 内核接单。老协议 / 旧会话 / 外部脚本里残留的其它 agent id
// 一律在这里被忽略，保证 relay / discuss / 编排 / 群成员都绕不过去。
const ACTIVE_EXECUTOR = 'nova-kernel';

module.exports = function createWsHandler({ config, store, models, skills, planner, agents, llm, utils, terminal, orchestrator, availability, getBuildVer, pairing, media }) {
  const { safeSend, findDanger, readJson } = utils;
  const findModel = models.findModel;
  // 用户图片落盘：base64 传给内核没问题，但历史里留 base64 会把 conversations.json 撑爆，
  // 只写 "[图片]" 又会让刷新后的历史彻底丢图。折中：存成 /uploads 文件，历史记 image_url。
  const IMG_SIGS = [
    ['/9j/', 'jpg', 'image/jpeg'],
    ['iVBORw0KGgo', 'png', 'image/png'],
    ['R0lGOD', 'gif', 'image/gif'],
    ['UklGR', 'webp', 'image/webp'],
  ];
  function sniffImage(b64) {
    const s = String(b64 || '');
    for (const [sig, ext, mime] of IMG_SIGS) if (s.startsWith(sig)) return { ext, mime };
    return { ext: 'png', mime: 'image/png' };
  }
  function userHistoryContent(text, images) {
    const list = Array.isArray(images) ? images.filter(x => typeof x === 'string' && x) : [];
    const urls = [];
    if (media && list.length) {
      for (const raw of list) {
        try {
          const b64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
          const { ext, mime } = sniffImage(b64);
          urls.push(media.put({ name: 'msg-' + Date.now() + '.' + ext, mime, data: b64 }).url);
        } catch (e) {
          // 单张存盘失败不影响消息入库，只是历史里少这一张
        }
      }
    }
    if (!urls.length) return text || '[图片]';
    const parts = [];
    if (text) parts.push({ type: 'text', text });
    urls.forEach(u => parts.push({ type: 'image_url', image_url: { url: u } }));
    return parts;
  }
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
    // 顺序很关键：nova-kernel 与普通对话走同一条通道，必须排第一。
    // huoshan 的 baseUrl 是空的、指向另一套订阅，订阅过期时整段 400，不能当默认大脑。
    // 同时跳过 baseUrl 为空的配置——空地址必然打不到正确的网关。
    for (const id of ['nova-kernel', 'deepseek', 'minimax', 'qwen38max', 'huoshan']) {
      const m = findModel(id);
      if (m && m.baseUrl && (m.canChat || m.canAgent) && hasCredentials(m)) return m.id;
    }
    const anyChat = models.listPublic().find(m => {
      const full = findModel(m.id);
      return m.canChat && full && full.baseUrl && hasCredentials(full);
    });
    return anyChat ? anyChat.id : '';
  }
  // ===== 重启后续跑（谁先接手都行：浏览器重连，或服务端自己兜底）=====
  // 交接文件是状态机：resume_queued → resumed（只认一次，防两个客户端重复续跑）。
  function takePendingResume() {
    const markerFile = path.join(config.dataDir, 'restart-pending.json');
    let q = null;
    try { q = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { return null; }
    if (!q || q.phase !== 'resume_queued' || !q.convId || !q.resumePrompt) return null;
    if (Date.now() - (q.queuedAt || q.ts || 0) > 180000) return null;
    try { if (typeof agents.isRunning === 'function' && agents.isRunning(q.convId)) return null; } catch {}
    try { utils.writeJson(markerFile, { ...q, phase: 'resumed', resumedAt: Date.now() }); } catch {}
    return q;
  }

  function resumeRun(ws, q) {
    const wrap = '工作台已按你的请求重启完成，配置已生效。刚才这轮因重启被打断。' +
      '请只把下面这个任务尚未说完的结论补完——已完成并落盘的部分不要重复做，也不要再次重启工作台。\n\n原始任务：\n' + q.resumePrompt;
    const modelCfg = findModel(ACTIVE_EXECUTOR);
    if (!modelCfg || !modelCfg.canAgent) return null;
    console.log('[nova] 重启后续跑会话 ' + q.convId);
    // Resume runs: force execute (the wrap text reads like a request but the job is
    // to finish work) and re-pin the original task anchor carried in the marker.
    const resumeOpts = {
      forceExecute: true,
      taskAnchor: q.taskAnchor || '',
      sourceTurn: Number(q.sourceTurn) || 0,
    };
    try { return agents.startRun(ws, modelCfg, wrap, q.convId, [], resumeOpts); } catch { return null; }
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

  // 「最近还在说话的那条连接」。
  // 为什么需要：一次 run 开始后，事件回调闭包里握着的是**开工那一刻的 ws**。
  // 浏览器一旦重连（心跳超时 / 服务重启 / 网络抖一下），旧 ws 就死了，
  // 之后所有 delta / flush / planUpdate / done 全写进死 socket ——
  // 服务端以为发出去了，前端一个字没收到，刷新才从库里看到。
  // 这是「发消息有时候看不到回复，必须刷新」的根因。
  let lastActiveWs = null;
  function getLiveWs() {
    if (lastActiveWs && lastActiveWs.readyState === 1) return lastActiveWs;
    for (const ws of wss.clients) if (ws.readyState === 1) return ws;
    return null;
  }

  // 把 WS 升级逻辑挂到 HTTP server 上
  function attachWss(server) {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://x');
      // 插件优先：外挂反代的 WS 升级（如 dsh 的 /api/events.*）由 proxies 插件转发
      if (pluginsHub && pluginsHub.handleUpgrade(req, socket, head, url.pathname)) return;
      if (url.pathname !== '/ws') return; // 非前端 WS（如 /node-ws 节点连接），交给其它处理器
      const token = url.searchParams.get('token');
      // 主令牌（本机）或已配对设备令牌（手机）都能连；设备令牌可单独吊销
      const isDevice = !!(pairing && token && token !== config.authToken && pairing.verify(token));
      if (token !== config.authToken && !isDevice) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    });
  }

  wss.on('connection', ws => {
    ws.isAlive = true;
    lastActiveWs = ws;
    // 构建版本下发：服务重启后，还开着的旧页面能自己知道「我跑的是旧前端」。
    // 没有这条时，改了 CSS 只能靠用户手动刷新，而且他没法判断刷没刷对。
    try { if (typeof getBuildVer === 'function') safeSend(ws, { type: 'build', ver: getBuildVer() }); } catch {}
    ws.on('close', () => { if (lastActiveWs === ws) lastActiveWs = null; });
    ws.on('pong', () => { ws.isAlive = true; });
    let proc = null;
    const killProc = () => { if (proc) { try { proc.kill('SIGTERM'); } catch {} proc = null; } };

    ws.on('message', async raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      // 心跳不参与「最近活跃连接」竞选：否则多标签页各 8s 一跳会把 lastActiveWs
      // 抢来抢去。带 convId 的消息现已改为按会话广播，不依赖这个；这里纯粹是让
      // 无 convId 的回退发送也能落到真正在发号施令的那条连接上。
      if (msg.type === 'ping') { safeSend(ws, { type: 'pong' }); return; }
      lastActiveWs = ws;   // 有话说 = 这条是活的

      // 断线补发：客户端重连后带 convId + lastSeq 请求断线期间漏掉的实时消息。
      // 缓冲里的消息已盖过 seq，这里直接原样发，不能再用 agent-service 的
      // 包装版（否则二次 record 把 seq 改掉，前端水位就乱了）。
      if (msg.type === 'resume') {
        const convId = msg.convId;
        const rep = wsReplay.since(convId, msg.lastSeq);
        if (rep.epoch !== msg.epoch) {
          // 服务端进程重启过，seq 从 1 重来；前端旧水位作废，整批重发。
          const all = wsReplay.since(convId, 0);
          for (const m of all.items) safeSend(ws, m);
          safeSend(ws, { type: 'resume_done', convId, epoch: rep.epoch, latest: all.latest, truncated: all.truncated });
          return;
        }
        for (const m of rep.items) safeSend(ws, m);
        safeSend(ws, { type: 'resume_done', convId, epoch: rep.epoch, latest: rep.latest, truncated: rep.truncated });
        return;
      }

      // 协议兼容：老客户端 / 外部脚本仍可能发 type:'chat'。
      // 单模式下没有第二条执行路径，这里把消息形状归一化成 run：
      // 多模态 messages 取最后一条的纯文本 + 图片块（转成 base64 放进 images）。
      // msg.model 若指向纯对话模型，run 分支的兜底会忽略它改挑执行器。
      if (msg.type === 'chat') {
        const last = Array.isArray(msg.messages) ? msg.messages[msg.messages.length - 1] : null;
        let text = msg.prompt || '';
        const images = [];
        if (last) {
          if (typeof last.content === 'string') text = last.content;
          else if (Array.isArray(last.content)) {
            text = (last.content.find(c => c && c.type === 'text') || {}).text || text;
            for (const c of last.content) {
              if (!c || c.type !== 'image_url') continue;
              const u = c.image_url && (c.image_url.url || c.image_url);
              if (typeof u !== 'string') continue;
              // provider 认 http URL 和纯 base64；data:...;base64, 前缀要先剥掉
              const m = u.match(/^data:[^,]+;base64,(.*)$/s);
              images.push(m ? m[1] : u);
            }
          }
        }
        msg = { ...msg, type: 'run', prompt: String(text || '').trim(), images: [...(msg.images || []), ...images] };
      }
      if (msg.type === 'run') {

        // 单执行器 + 远程节点例外：
        // 默认一律归到 Nova 内核（老客户端 / 旧会话残留的 codex/hermes 选值全部忽略，
        // 避免「换个入口又派给挂掉的执行器」）。唯一例外是客户端显式选了 type=node 的
        // 远程节点模型——它是用户明确要的「控制别的客户端」能力，不引入新的本地执行器。
        const rawPrompt = (msg.prompt || '').trim();
        const incomingImages = Array.isArray(msg.images)
          ? msg.images.filter(x => typeof x === 'string' && x) : [];
        // 只贴图片不打字是正常用法（截图后直接 Ctrl+V 就发了）。以前这里
        // 只判 prompt 为空就 return，前端已经进了"正在思考…"，于是这一轮
        // 什么都不会发生，用户看到的就是"发了图片他怎么不理我"。
        if (!rawPrompt && !incomingImages.length) return;
        // ===== User audit reply (step 4/4): resolve a pending spot-check =====
        // Exact short replies close the audit without spawning a run. Keeps the
        // human-in-the-loop tier real; anything else falls through to normal run.
        const auditMatch = /^抽检(通过|没问题|ok|有问题|不通过|不行)$/i.exec(rawPrompt);
        if (auditMatch) {
          const accepted = !/问题|不通过|不行/.test(auditMatch[1]);
          const auditConv = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : null;
          const ok = auditConv ? userAudit.resolveRecord(config.dataDir, auditConv, accepted) : false;
          store.appendMessage(auditConv || store.createConversation().id, {
            role: 'assistant', content: ok
              ? (accepted ? '✅ 已记录：抽检通过。' : '⚠ 已记录：抽检有问题，后续会重点关注。')
              : '（没有待处理的抽检记录。）',
            at: Date.now(), model: 'system', mode: 'system', rc: 0,
          });
          safeSend(ws, { type: 'assistant_flush', convId: auditConv });
          safeSend(ws, { type: 'done', mode: 'agent', rc: 0, elapsed: '0', convId: auditConv });
          return;
        }
        let modelCfg = findModel(ACTIVE_EXECUTOR);
        if (msg.model && msg.model !== ACTIVE_EXECUTOR) {
          const wanted = findModel(msg.model);
          if (wanted && wanted.type === 'node' && wanted.canAgent) modelCfg = wanted;
        }
        if (!modelCfg || !modelCfg.canAgent) {
          safeSend(ws, { type: 'error', text: 'Nova 内核未就绪，请到「模型与执行器」里检查配置' });
          return;
        }
        // skill 仍把完整定义注入 prompt，但不再借机把执行器切成 hermes
        // 纯图片消息没有文字，给一句明确的默认意图，别让模型收到空 prompt 后瞎猜
        let execPrompt = rawPrompt || '我发了一张图片，没有额外文字。先看清图片内容，告诉我你看到了什么。';
        if (msg.skill) {
          const hSkill = skills.findHermesSkill(msg.skill);
          if (hSkill) {
            execPrompt = `请加载并使用技能「${hSkill.name}」处理以下任务（技能介绍：${hSkill.desc}）。技能完整定义如下：\n\n${hSkill.content}\n\n=== 用户任务 ===\n${rawPrompt}`;
          }
        }

        // 执行器可用性前置拦截：没装/没配就别启动。
        // 以前是照样 spawn，用户只看得到一行 `spawn /bin/sh ENOENT`，既不知道
        // 哪个执行器不可用，也不知道该改用谁 —— 手动选了 hermes 时尤其明显。
        // 远程节点的在线判断是 modelCfg 级（具体 nodeId），不是 type 级缓存能表达的，
        // 交给 startRun 内部的 checkExecutor 用准确原因拦截；这里放行。
        const isRemoteNode = modelCfg.type === 'node';
        const execId = ['codex', 'hermes', 'dsh', 'node', 'nova-kernel'].includes(modelCfg.type) ? modelCfg.type : modelCfg.id;
        if (availability && !isRemoteNode) {
          const st = availability.cached(execId);
          if (st && !st.ok) {
            safeSend(ws, {
              type: 'error',
              text: `Nova 内核当前不可用：${st.reason || '未知原因'}。可运行 npm run kernel:install 重装内核；若刚装完，等一分钟缓存过期后重试。`,
            });
            safeSend(ws, { type: 'done', mode: 'agent', model: modelCfg.id, rc: -1, elapsed: '0', convId: msg.convId || null });
            return;
          }
        }

        const prompt = execPrompt;
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        agents.stopDiscuss(convId);
        // 用户消息落库：图片存成 /uploads/*.png，历史里记 image_url，不塞 base64
        // （base64 直接进 conversations.json 会让它暴涨；只写 "[图片]" 占位则刷新后图就没了）
        store.appendMessage(convId, { role: 'user', content: userHistoryContent(rawPrompt, msg.images), at: Date.now(), model: modelCfg.id, mode: 'agent' });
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
        // 图片 base64 数组：内核组装成多模态消息，模型真能看见（不是附件链接文字）
        const images = Array.isArray(msg.images) ? msg.images.filter(x => typeof x === 'string' && x) : [];
        proc = agents.startRun(ws, modelCfg, prompt, convId, images);
        return;
      } else if (msg.type === 'relay') {
        // 接力协作：多个 agent 依次接力执行同一任务
        const agentsList = [ACTIVE_EXECUTOR]; // 单执行器：忽略客户端传来的其它 agent
        if (!agentsList.length) { safeSend(ws, { type: 'error', text: '接力需要至少一个可执行 agent' }); return; }
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        store.appendMessage(convId, { role: 'user', content: msg.prompt, at: Date.now(), model: agentsList[0], mode: 'relay' });
        agents.stopDiscuss(convId);
        agents.runRelay(ws, agentsList, msg.prompt, convId);
        return;
      } else if (msg.type === 'discuss') {
        // 群聊讨论：agent 们围绕话题互相接话
        const agentsList = [ACTIVE_EXECUTOR]; // 单执行器：忽略客户端传来的其它 agent
        if (!agentsList.length) { safeSend(ws, { type: 'error', text: '讨论需要至少一个 agent' }); return; }
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        const rounds = Math.max(1, Math.min(5, parseInt(msg.rounds) || 2));
        store.appendMessage(convId, { role: 'user', content: msg.prompt, at: Date.now(), model: agentsList[0], mode: 'discuss' });
        agents.runDiscuss(ws, agentsList, msg.prompt, convId, rounds);
        return;
      } else if (msg.type === 'orchestrate') {
        // 编排：大脑拆步骤，执行一律由 Nova 内核完成
        const brainId = msg.brain || findDefaultBrain();
        if (!findModel(brainId)) { safeSend(ws, { type: 'error', text: '大脑模型不存在' }); return; }
        const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
        store.appendMessage(convId, { role: 'user', content: msg.prompt, at: Date.now(), model: 'orchestrate', mode: 'orchestrate' });
        agents.stopDiscuss(convId);
        orchestrator.runOrchestrate(ws, msg.prompt, convId, brainId, [ACTIVE_EXECUTOR]);
        return;
      } else if (msg.type === 'update_group') {
        // 微信群化：会话中途增/删群成员（不重建会话）
        const convId = msg.convId;
        if (!convId || !store.getConversation(convId)) { safeSend(ws, { type: 'error', text: '会话不存在' }); return; }
        const newAgentIds = [ACTIVE_EXECUTOR]; // 群成员同样只剩内核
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
        const modelCfg = findModel(ACTIVE_EXECUTOR);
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
        // 上线即补发：手机锁屏/切后台期间 WS 断过的话，ask_user 的提问可能没送到，
        // 这里把仍挂起的提问重发给这条新连接（否则用户看不到、服务端白等 5 分钟）
        try {
          const nAsk = agents.resendPendingAsks ? agents.resendPendingAsks(ws) : 0;
          if (nAsk) console.log('[ask] 补发挂起提问', nAsk, '条');
        } catch (e) { console.log('[ask] 补发失败:', e.message); }
        // 重启后自动续跑：前端重连会发 running（"我上线了"的信号）。
        // 若交接文件停在 resume_queued，说明新壳已报备完、正等客户端回来接手，
        // 这里把被中断的问题重新喂给内核，让它把结论说完（不重复已完成的事）。
        const q = takePendingResume();
        if (q) resumeRun(ws, q);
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
    // 连接断开 ≠ 用户停止。刷新页面、锁屏、心跳超时、网络抖动都只是「观众离开」，
    // 后台任务必须照常跑完并落库，结果在会话历史里，重连后补发。
    // 旧实现这里无条件 killProc()，配 adapter 里 cancel() 无参时 stopped 默认 true，
    // 把所有断连都写成「用户主动停止」——既冤枉用户，又真把跑到一半的任务杀了，
    // 于是「先报错、刷新页面又正常」：刷新只是重开连接，任务早被上一连接掐死。
    // 真正要停任务只有一条路：客户端显式发 type:'stop'（见消息分支）。
    ws.on('close', () => { if (terminal) terminal.closeByWs(ws); });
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

  // 服务端兜底：浏览器没回来（比如用户只在微信里聊），重启后照样把话说完
  function resumePending() {
    const q = takePendingResume();
    if (!q) return false;
    const fakeWs = { readyState: 1, __virtual: true, __channel: 'resume', send() {} };
    resumeRun(fakeWs, q);
    return true;
  }

  return { attachWss, wss, broadcast, setPlugins, getLiveWs, resumePending };
};