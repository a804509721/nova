// ============================================================
// Nova — 微信（个人号）通道
// ------------------------------------------------------------
// 走腾讯 iLink Bot API（不是 hook、不逆向客户端）：
//   GET/POST  https://ilinkai.weixin.qq.com/ilink/bot/getupdates   长轮询收消息
//   POST      .../ilink/bot/sendmessage                           发消息（必须回带 context_token）
// 凭据来自 tools/weixin-login.py 扫码后写入 data/channels/weixin.json。
//
// 设计取舍：
//   - 一条微信消息 = Nova 里的一次 run，复用 agents.startRun；
//   - 用一个"假 ws"接流：agent 的事件本来就走 safeSend(ws, obj)，只要这个对象有
//     readyState=1 和 send()，整条链路一个字都不用改；
//   - 只把「正文 + 机械小结」发回微信：命令行/JSON 过程发到手机上没人看；
//   - 每个 peer 一条串行队列，避免用户在微信里连发两条把上下文跑乱。
// ============================================================
const { toWeixinText } = require('./md-plain');
const { parseApprovalAnswer, formatApprovalPrompt, formatAskPrompt, createVirtualWs } = require('./prompt-bridge');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE_INFO = { channel_version: '2.2.0' };
const EP_UPDATES = 'ilink/bot/getupdates';
const EP_SEND = 'ilink/bot/sendmessage';
const EP_TYPING = 'ilink/bot/sendtyping';
const LONG_POLL_MS = 40000;
const API_TIMEOUT_MS = 20000;

// 本轮统计一行：每次回复末尾都带，让人随时看得见缓存有没有生效
function formatRunStats(usage) {
  const u = usage || {};
  const inTok = Number(u.inTokens ?? u.in ?? u.prompt_tokens) || 0;
  const cached = Number(u.cachedTokens ?? u.cached ?? 0) || 0;
  if (!inTok) return '';
  const kk = (x) => {
    const v = Number(x) || 0;
    if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
    return String(v);
  };
  const pct = Math.round((cached / inTok) * 100);
  const cost = Number(u.cost) || 0;
  return '缓存 ' + pct + '%（输入 ' + kk(inTok) + ' · 命中 ' + kk(cached) + '）'
    + (cost ? ' · 成本 ' + cost.toFixed(3) : '');
}

// 用量/命中率概览：微信里问一句就能看，不用开网页
function formatUsageOverview(insights, recent) {
  const u = (insights && insights.usage) || {};
  const n = (x) => (Number(x) || 0).toLocaleString('en-US');
  const kk = (x) => {
    const v = Number(x) || 0;
    if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
    return String(v);
  };
  const calls = Number(u.calls) || 0;
  if (!calls) return '还没有用量记录（跑几轮再问我）';
  const inTok = Number(u.inTokens) || 0;
  const cached = Number(u.cachedTokens) || 0;
  const hit = inTok ? Math.round((cached / inTok) * 100) : 0;
  const avg = calls ? Math.round((Number(u.latencyMs) || 0) / calls / 1000) : 0;
  return [
    '用量概览（累计）',
    '调用 ' + n(calls) + ' 次',
    '输入 ' + kk(inTok) + ' · 输出 ' + kk(u.outTokens),
    '缓存命中 ' + kk(cached) + '（' + hit + '%）',
    '成本 ' + (Number(u.cost) || 0).toFixed(2) + ' · 平均 ' + avg + 's/次',
    // 累计里有 100 多条"还没有 cached 字段"的老记录，会把命中率稀释成假低；
    // 近期（只算真正报了 cached 的调用）才是当下真实水平。
    recent && recent.in
      ? '近 24h：输入 ' + kk(recent.in) + ' · 命中 ' + kk(recent.cached) + '（' + Math.round((recent.cached / recent.in) * 100) + '%）'
      : '',
  ].filter(Boolean).join('\n');
}

module.exports = function createWeixinChannel({ config, store, storeV2, models, agents, log }) {
  const dir = path.join(config.dataDir, 'channels');
  const credPath = path.join(dir, 'weixin.json');
  const syncPath = path.join(dir, 'weixin-sync.json');
  const mapPath = path.join(dir, 'weixin-sessions.json');
  // 在途台账：哪条微信消息正在跑、还没回。进程被杀（重启/崩溃）后
  // 靠它认出「这条永远不会有回复了」，起来时补一句。
  // 不能拿会话 status 判断 —— 实测重启后那条会话被记成 failed/done，
  // 按 status==='running' 去扫根本扫不到（这就是 2026-11-18 那次漏报的原因）。
  const inflightPath = path.join(dir, 'weixin-inflight.json');
  // 跨端镜像台账：{ convId: 过期时间戳 }
  const mirrorPath = path.join(dir, 'weixin-mirror.json');
  const mirrorBuf = new Map();   // convId -> 已收到的 delta 文本
  const say = (m) => { try { (log || console.log)('[weixin] ' + m); } catch {} };

  let creds = null;
  let running = false;
  let stopped = false;
  let syncBuf = '';
  let sessions = {};          // weixin user_id -> nova convId
  const seen = new Map();     // 去重：msg key -> ts
  const queues = new Map();   // peer -> Promise chain
  // 等用户回复的交互提示：审批 / ask_user。键是 peer，值是 {id,...}
  const pendingApproval = new Map();
  const pendingAsk = new Map();

  function loadJson(p, dflt) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dflt; }
  }
  function saveJson(p, v, mode) {
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(v, null, 2), { encoding: 'utf8', ...(mode ? { mode } : {}) });
    } catch (e) { say('写盘失败 ' + p + ': ' + e.message); }
  }

  function headers(body) {
    const uin = Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
    const h = {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': uin,
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': String((2 << 16) | (2 << 8)),
    };
    if (body != null) h['Content-Length'] = String(Buffer.byteLength(body, 'utf8'));
    if (creds && creds.token) h.Authorization = 'Bearer ' + creds.token;
    return h;
  }

  async function api(endpoint, payload, timeoutMs) {
    const body = payload == null ? null
      : JSON.stringify({ ...payload, base_info: BASE_INFO });
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs || API_TIMEOUT_MS);
    try {
      const r = await fetch(creds.base_url.replace(/\/$/, '') + '/' + endpoint, {
        method: body == null ? 'GET' : 'POST',
        headers: headers(body),
        body: body == null ? undefined : body,
        signal: ctl.signal,
      });
      const text = await r.text();
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 160));
      return text ? JSON.parse(text) : {};
    } finally { clearTimeout(t); }
  }

  /* ---------------- 收 ---------------- */

  async function pollOnce() {
    let resp;
    try {
      resp = await api(EP_UPDATES, { get_updates_buf: syncBuf }, LONG_POLL_MS);
    } catch (e) {
      // 长轮询超时是正常的：iLink 在没消息时不回，abort 掉当空转
      if (e.name !== 'AbortError') say('getupdates 失败：' + e.message);
      return;
    }
    if (resp && resp.get_updates_buf && resp.get_updates_buf !== syncBuf) {
      syncBuf = String(resp.get_updates_buf);
      saveJson(syncPath, { get_updates_buf: syncBuf });
    }
    const msgs = Array.isArray(resp && resp.msgs) ? resp.msgs : [];
    for (const m of msgs) {
      try { await onMessage(m); } catch (e) { say('处理入站出错：' + e.message); }
    }
  }

  function extractText(itemList) {
    for (const it of itemList || []) {
      if (it && it.type === 1 && it.text_item && it.text_item.text) return String(it.text_item.text);
      if (it && it.voice_item && it.voice_item.text) return String(it.voice_item.text);
    }
    return '';
  }

  function convFor(userId) {
    const key = String(userId || '').trim();
    if (sessions[key] && store.getConversation(sessions[key])) return sessions[key];
    const c = store.createConversation('微信 · ' + key.slice(0, 10));
    // 渠道标记：会话列表/侧栏靠它区分来源（网页发起的会话没有这个字段）。
    // 对齐 Hermes 的 SessionSource(platform/chat_id) 与 openclaw 的 sessionKey：跨端共享记忆，
    // 但对话流各自一份，不互相串。
    try { store.setConversationMeta(c.id, { channel: 'weixin', channelPeer: key }); } catch {}
    sessions[key] = c.id;
    saveJson(mapPath, sessions, 0o600);
    say('新会话 ' + c.id + ' ← ' + key);
    return c.id;
  }

  // 用户在微信里回了「1/2/3/0」或一段内容 → 交给对应的 pending resolve
  async function handlePendingAnswer(peer, text, ctxToken) {
    const ap = pendingApproval.get(peer);
    if (ap) {
      const entry = agents.pendingApprovals && agents.pendingApprovals.get(ap.id);
      // 审批本身已经不存在了（超时/重启丢了）：这条消息不能再当答案吞掉，
      // 否则用户每发一句都被"还在等你确认"顶回来，表现为通道哑掉。
      if (!entry || !entry.resolve) {
        pendingApproval.delete(peer);
        send(peer, '（上一条待确认已超时，不再等答复）', ctxToken);
        return false;
      }
      const ans = parseApprovalAnswer(text);
      if (ans.handled) {
        pendingApproval.delete(peer);
        entry.resolve({ allow: ans.allow, scope: ans.scope });
        send(peer, ans.allow ? '✅ 已允许（' + (ans.scope === 'always' ? '永久' : ans.scope === 'session' ? '本会话' : '本次') + '）' : '⛔ 已拒绝', ctxToken);
        return true;
      }
      // 不是答案：提醒一次，别把它当成新任务悄悄丢掉
      send(peer, '这条还在等你确认：回复 1 允许一次 · 2 本会话允许 · 3 永久允许 · 0 拒绝', ctxToken);
      return true;
    }

    const ask = pendingAsk.get(peer);
    if (ask) {
      pendingAsk.delete(peer);
      const entry = agents.pendingAskUsers && agents.pendingAskUsers.get(ask.id);
      if (entry && entry.resolve) {
        // 允许用序号回答
        let answer = String(text || '').trim();
        const n = Number(answer);
        if (ask.options && ask.options.length && Number.isInteger(n) && n >= 1 && n <= ask.options.length) {
          answer = ask.options[n - 1];
        }
        entry.resolve(answer);
        send(peer, '已回复：' + answer, ctxToken);
        return true;
      }
      // 问题已经超时（run 结束/重启后 pendingAskUsers 里就没这条了）。
      // 以前这里 return true，把用户接下来每一句都换成"这个问题已经超时了"吃掉，
      // 2026-11-19 20:10 那次"你不回消息？"就是这么被吞的。改成放行，当新任务处理。
      send(peer, '（上一条提问已超时，已忽略，按新消息处理）', ctxToken);
      return false;
    }
    return false;
  }

  async function onMessage(msg) {
    const from = String((msg && msg.from_user_id) || '').trim();
    if (!from || !creds) return;
    if (from === creds.account_id) return;              // 自己发的，回环丢弃
    const key = String(msg.msg_id || (msg.context_token || '') + ':' + (msg.create_time || ''));
    const now = Date.now();
    for (const [k, ts] of seen) if (now - ts > 300000) seen.delete(k);
    if (key && seen.has(key)) return;
    if (key) seen.set(key, now);

    const text = extractText(msg.item_list);
    if (!text.trim()) { say('非文本消息，本轮先不处理 from=' + from); return; }
    const ctxToken = String(msg.context_token || '');

    say('收到 ' + from.slice(0, 12) + '：' + text.slice(0, 40));

    // 正在等审批 / ask_user：这条消息先当答案，不当新任务
    if (await handlePendingAnswer(from, text, ctxToken)) return;

    // 微信里的本地指令：问用量/命中率，直接回，不起 run（不烧 token）
    if (/^\s*(\/usage|用量|命中率|缓存命中|成本)\s*$/i.test(text)) {
      let body = '用量数据暂不可用';
      try {
        // 用 eventBus 的全局汇总（getInsights(null) 不带全局用量，会误报"还没有记录"）
        const t = (storeV2 && storeV2.eventBus && storeV2.eventBus.getUsageSummary
          ? storeV2.eventBus.getUsageSummary().totals : null) || {};
        let recent = null;
        try {
          const evs = storeV2.eventBus.query({ types: ['usage'], since: Date.now() - 86400000 }) || [];
          let rin = 0, rcached = 0;
          for (const e of evs) {
            const d = e.data || {};
            if (d.cachedTokens == null) continue;   // 只算真正报了命中的调用
            rin += Number(d.inTokens) || 0;
            rcached += Number(d.cachedTokens) || 0;
          }
          if (rin) recent = { in: rin, cached: rcached };
        } catch {}
        body = formatUsageOverview({ usage: {
          calls: t.calls, inTokens: t.in, outTokens: t.out,
          cachedTokens: t.cached, cost: t.cost,
          latencyMs: (Number(t.avgLatencyMs) || 0) * (Number(t.calls) || 0),
        } }, recent);
      } catch (e) { body = '用量读取失败：' + e.message; }
      send(from, body, ctxToken);
      return;
    }
    const prev = queues.get(from) || Promise.resolve();
    const task = prev.then(() => runOne(from, text, ctxToken)).catch((e) => say('run 失败：' + e.message));
    queues.set(from, task);
  }

  /* ---------------- 跑一轮 + 回 ---------------- */

  function runOne(peer, prompt, ctxToken) {
    return new Promise((resolve) => {
      const convId = convFor(peer);
      const modelCfg = models.findModel('nova-kernel') || models.listPublic()[0];
      if (!modelCfg) { say('没有可用执行器'); resolve(); return; }

      let text = '';
      let lastUsage = null;
      let finished = false;
      const finish = (why) => {
        if (finished) return;
        finished = true;
        const stats = formatRunStats(lastUsage);
        const body = ((text || '').trim() || (why === 'ok' ? '（这一轮没有文字输出）' : ('（执行失败：' + why + '）')))
          + (stats ? '\n\n— ' + stats : '');
        // 先把回复发出去，再销台账：send 失败也销——重发提示比一直挂着重复提醒更好
        send(peer, body, ctxToken).finally(() => { clearInflight(peer); resolve(); });
      };

      // 记账：这条消息从此刻起「在途」，进程若在回复前被杀，起来时补一句提示
      markInflight(peer, convId, prompt);

      // 假 ws：agent 的 safeSend(ws, obj) 只要求 readyState 和 send()
      // __virtual 标记很关键：带 convId 的事件在 agent-service 里默认走 broadcast
      // （只发给浏览器连接），没有这个标记就永远收不到 delta/done，只能等 8 分钟超时。
      // 假 ws：agent 的 safeSend(ws, obj) 只要求 readyState 和 send()
      // __virtual 标记很关键：带 convId 的事件在 agent-service 里默认走 broadcast
      // （只发给浏览器连接），没有这个标记就永远收不到 delta/done，只能等 8 分钟超时。
      //
      // approval / askUser 以前被丢掉——用户在微信里根本看不到"要不要批准"，
      // 两分钟超时后按拒绝处理，现象就是"我没拒绝但命令被拒了"。
      // 现在把它们转成文字发出去，用户回数字即可（见 handlePendingAnswer）。
      const fakeWs = createVirtualWs({
        convId,
        channel: 'weixin',
        onText: (t) => { text += t; },
        onUsage: (u) => { lastUsage = u; },
        onError: (t) => say('run error: ' + t),
        onDone: (ev) => finish(ev.rc === 0 || ev.rc == null ? 'ok' : String(ev.reason || ev.rc)),
        // 注意：这里必须用 send()，不能用 say()——say 只是写 service.log 的日志函数，
        // 用它等于"提示只进了日志，微信那头一个字都收不到"（2026-11-19 现场：
        // Nova 在 20:04 问 NPM 账号密码，日志里有 [weixin] ❓ 但用户没见过这条，
        // 5 分钟后提问超时，它只好自己去翻 sqlite）。
        onApproval: (ev) => {
          pendingApproval.set(peer, { id: ev.id, at: Date.now() });
          say('审批提示已发出 id=' + ev.id);
          send(peer, formatApprovalPrompt(ev), ctxToken);
        },
        onAskUser: (ev) => {
          pendingAsk.set(peer, { id: ev.id, options: ev.options || [], at: Date.now() });
          say('提问已发出 id=' + ev.id);
          send(peer, formatAskPrompt(ev), ctxToken);
        },
      });

      store.appendMessage(convId, { role: 'user', content: prompt, at: Date.now(), model: modelCfg.id, mode: 'weixin' });
      try {
        agents.startRun(fakeWs, modelCfg, prompt, convId, []);
        say('run 已启动 conv=' + convId);
      } catch (e) {
        say('startRun 抛错：' + e.message);
        clearInflight(peer);
        resolve();
        return;
      }
      // 兜底：8 分钟还没 done 就别让 peer 的队列堵死
      setTimeout(() => finish('超时'), 480000);
    });
  }

  async function send(to, text, ctxToken) {
    // 微信客户端不渲染 markdown，也收不到 image_item（实测只显示文字），
    // 所以发出去之前统一洗成纯文本：图片 → 「[图片] 描述」+ 公网链接。
    const body = toWeixinText(String(text)).slice(0, 3500);
    const clientId = 'nova-' + crypto.randomBytes(8).toString('hex');
    const msg = {
      from_user_id: '', to_user_id: to, client_id: clientId,
      message_type: 2, message_state: 2,
      item_list: [{ type: 1, text_item: { text: body } }],
    };
    if (ctxToken) msg.context_token = ctxToken;
    try {
      const r = await api(EP_SEND, { msg });
      say('已回复 ' + to.slice(0, 12) + '（' + body.length + ' 字）ret=' + (r && r.ret));
    } catch (e) {
      say('发送失败：' + e.message);
    }
  }

  /* ---------------- 跨端镜像：把网页里跑的这轮结果推回微信 ---------------- */
  // 场景（2026-11-18 实测）：陛下只在微信里聊，工作台重启后续跑发生在网页，
  // 微信这头一声不响 —— 他看到的就只有「重启」发出去、然后没有下文。
  // 机制：标注某个会话为"需要镜像"，通道订阅广播事件，收满 delta 后整段发过去，用完即删。

  function peerByConv(convId) {
    for (const [p, c] of Object.entries(sessions || {})) if (c === convId) return p;
    return null;
  }

  function mirrorConv(convId, ttlMs) {
    if (!convId) return;
    const all = readMirror();
    all[convId] = Date.now() + (ttlMs || 10 * 60 * 1000);
    saveJson(mirrorPath, all, 0o600);
  }

  // 直接给某个会话对应的微信用户发一条（重启报备用）
  function notifyPeer(convId, text) {
    const peer = peerByConv(convId);
    if (!peer || !text) return false;
    send(peer, text, '');
    return true;
  }

  // 广播回调：只认被标注的会话，一次用完即删
  function onBroadcast(ev) {
    try {
      if (!ev || !ev.convId) return;
      const all = readMirror();
      const until = all[ev.convId];
      if (!until) return;
      if (Date.now() > until) { delete all[ev.convId]; saveJson(mirrorPath, all, 0o600); return; }
      if (ev.type === 'delta' && typeof ev.text === 'string') {
        mirrorBuf.set(ev.convId, (mirrorBuf.get(ev.convId) || '') + ev.text);
        return;
      }
      if (ev.type === 'done') {
        const text = (mirrorBuf.get(ev.convId) || '').trim();
        mirrorBuf.delete(ev.convId);
        delete all[ev.convId];
        saveJson(mirrorPath, all, 0o600);
        const peer = peerByConv(ev.convId);
        if (peer && text) send(peer, text, '');
      }
    } catch (e) { say('镜像失败：' + e.message); }
  }

  /* ---------------- 生命周期 ---------------- */

  // ===== 在途台账 =====
  function readInflight() {
    const v = loadJson(inflightPath, {});
    return v && typeof v === 'object' ? v : {};
  }
  function readMirror() {
    const v = loadJson(mirrorPath, {});
    return v && typeof v === 'object' ? v : {};
  }

  function markInflight(peer, convId, prompt) {
    const all = readInflight();
    all[peer] = { convId, at: Date.now(), prompt: String(prompt || '').slice(0, 200) };
    saveJson(inflightPath, all, 0o600);
  }
  function clearInflight(peer) {
    const all = readInflight();
    if (!all[peer]) return;
    delete all[peer];
    if (Object.keys(all).length) saveJson(inflightPath, all, 0o600);
    else { try { fs.unlinkSync(inflightPath); } catch {} }
  }

  // 上次退出时还有消息在途（重启 / 崩溃）：那条永远等不到回复了——
  // 进程一死，run 的回调、fakeWs、这轮的 context_token 全没了，send() 根本没机会执行。
  // 真实事故：重启正好落在「详细介绍你自己」这轮中途，微信那头一个字都没收到，
  // 正文只流进了网页（续跑走广播），用户只能问「为什么这个回复微信没有收到」。
  // 起来时补一句，别让人在手机那头干等。
  function noticeInterrupted() {
    let all = {};
    try { all = readInflight(); } catch { return; }
    const peers = Object.keys(all);
    if (!peers.length) return;
    for (const peer of peers) {
      const rec = all[peer] || {};
      say('上次退出时 ' + peer.slice(0, 12) + ' 的消息在途被打断（conv=' + (rec.convId || '?') + '），补一句提示');
      send(peer, '（上一条被工作台重启打断，没来得及回你——重发一次那句，我接着答）', '');
      clearInflight(peer);
    }
  }

  function start() {
    creds = loadJson(credPath, null);
    if (!creds || !creds.token || !creds.account_id) { say('未登录，通道不启动（先跑 tools/weixin-login.py）'); return false; }
    syncBuf = String((loadJson(syncPath, {}) || {}).get_updates_buf || '');
    sessions = loadJson(mapPath, {}) || {};
    if (running) return true;
    running = true;
    stopped = false;
    say('通道启动 account=' + creds.account_id);
    (async () => {
      noticeInterrupted();
      while (!stopped) {
        try { await pollOnce(); } catch (e) { say('轮询异常：' + e.message); }
        await new Promise((r) => setTimeout(r, stopped ? 0 : 800));
      }
      say('通道停止');
    })();
    return true;
  }

  function stop() { stopped = true; running = false; }
  function status() {
    if (!creds) creds = loadJson(credPath, null);
    return {
      bound: !!(creds && creds.token),
      account: creds && creds.account_id,
      running,
      peers: Object.keys(sessions || {}).length,
    };
  }

  return { start, stop, status, send, notifyPeer, mirrorConv, onBroadcast, peerByConv, formatUsageOverview };
};

// 单测/其它模块直接用（不必起通道）
module.exports.formatUsageOverview = formatUsageOverview;
module.exports.formatRunStats = formatRunStats;
