// ============================================================
// Nova — 统一会话访问层
//
// 外壳 JSON（conversations.json）是唯一的会话事实源；内核的 sessionId 只是
// 一个可恢复的游标，落盘到会话对象上，不再放在进程内存 Map —— 否则重启后
// 映射丢失，续聊会开新会话。
//
// 同时提供 fork / export / insights / timeline，数值一律来自事件流的真实
// usage 事件，没有任何基于文本长度的 token 推算。
// ============================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const eventBus = require('./src/event-bus');

module.exports = function createStoreV2({ store, config, models }) {
  const DATA_DIR = config.dataDir || eventBus.DATA_DIR;
  const GATEWAY_USAGE = path.join(DATA_DIR, 'gateway-usage.jsonl');

  function uid(n) { return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n); }

  // ---- 内核 sessionId 游标（持久化） ----
  function getSessionId(convId) {
    const c = store.getConversation(convId);
    return (c && (c.kernelSessionId || c.devagentSessionId)) || null; // 兼容旧数据的历史键名
  }
  function setSessionId(convId, sid) {
    if (!convId || !sid) return false;
    const ok = store.setConversationMeta(convId, { kernelSessionId: sid });
    if (ok) eventBus.append({ convId, type: 'session.bind', data: { sessionId: sid } });
    return ok;
  }

  // ---- 分支 ----
  function forkConversation(convId, opts) {
    const o = opts || {};
    const src = store.getConversation(convId);
    if (!src) return null;
    let msgs = Array.isArray(src.messages) ? JSON.parse(JSON.stringify(src.messages)) : [];
    if (o.atMsgId) {
      const i = msgs.findIndex(m => String(m.id) === String(o.atMsgId));
      if (i >= 0) msgs = msgs.slice(0, i + 1);
    }
    const cfg = {
      model: src.model || (msgs[0] && msgs[0].model) || null,
      groupAgents: src.groupAgents || null,
      groupRounds: src.groupRounds || null,
    };
    const fresh = store.createConversation((src.title || '会话') + ' · 分支', cfg);
    store.setConversationMeta(fresh.id, {
      messages: msgs.map(m => ({ ...m, id: m.id || uid(8) })),
      forkedFrom: convId,
      forkedAt: Date.now(),
      kernelSessionId: null,
    });
    eventBus.append({ convId: fresh.id, type: 'session.fork', data: { from: convId, atMsgId: o.atMsgId || null, messages: msgs.length } });
    return store.getConversation(fresh.id);
  }

  // ---- 导出 ----
  function exportConversation(convId, format) {
    const c = store.getConversation(convId);
    if (!c) return null;
    const fmt = format === 'json' ? 'json' : 'markdown';
    if (fmt === 'json') return { format, filename: safeName(c.title) + '.json', content: JSON.stringify(c, null, 2) };

    const lines = [`# ${c.title || '会话'}`, ''];
    lines.push(`- 会话 ID: \`${c.id}\``);
    lines.push(`- 创建: ${new Date(c.createdAt || Date.now()).toISOString()}`);
    lines.push(`- 状态: ${c.status || 'idle'}`);
    if (c.forkedFrom) lines.push(`- 分支自: \`${c.forkedFrom}\``);
    lines.push('', '---', '');
    for (const m of (c.messages || [])) {
      const who = m.role === 'user' ? '用户' : m.role === 'tool' ? '工具' : (m.model || '助手');
      const at = m.at ? new Date(m.at).toISOString() : '';
      lines.push(`### ${who}${at ? ' · ' + at : ''}`, '');
      if (m.role === 'tool') {
        lines.push('```text', String(m.output || m.content || '').slice(0, 20000), '```', '');
      } else {
        lines.push(String(m.content || ''), '');
      }
    }
    eventBus.append({ convId, type: 'session.export', data: { format: fmt } });
    return { format: fmt, filename: safeName(c.title) + '.md', content: lines.join('\n') };
  }
  function safeName(s) { return String(s || 'nova-session').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60); }

  // ---- 真实用量：从事件流聚合，不做任何推算 ----
  function readGatewayUsage() {
    let raw;
    try { raw = fs.readFileSync(GATEWAY_USAGE, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return []; return []; }
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        // 旧版 llm.js 用字符数推算 token 且不写 usageSource；这类历史行一律标为推算值，
        // 不与 provider 上报的真实 usage 混在一起。
        if (!r.usageSource) { r.estimated = true; r.usageSource = 'legacy-approx'; }
        out.push(r);
      } catch { /* 跳过损坏行 */ }
    }
    return out;
  }

  function modelContextWindow(modelId) {
    try {
      const list = models && typeof models.listPublic === 'function' ? models.listPublic() : [];
      const m = list.find(x => x.id === modelId) || {};
      const w = Number(m.contextWindow || m.ctxWindow || (m.params && m.params.contextWindow));
      return Number.isFinite(w) && w > 0 ? w : null;
    } catch { return null; }
  }

  function getInsights(convId) {
    const events = convId ? eventBus.query({ convId }) : [];
    const usageEvents = events.filter(e => e.type === 'usage');
    // provider 没回 usage 时保留的兜底推算记录单独计数，不计入真实用量
    const realUsageEvents = usageEvents.filter(e => !(e.data || {}).estimated);
    const estimatedCalls = usageEvents.length - realUsageEvents.length;
    const sum = { inTokens: 0, outTokens: 0, cachedTokens: 0, cost: 0, latencyMs: 0, calls: 0 };
    for (const e of realUsageEvents) {
      const d = e.data || {};
      sum.inTokens += Number(d.inTokens) || 0;
      sum.cachedTokens += Number(d.cachedTokens) || 0;
      sum.outTokens += Number(d.outTokens) || 0;
      sum.cost += Number(d.cost) || 0;
      sum.latencyMs += Number(d.latencyMs) || 0;
      sum.calls += 1;
    }
    const totalTokens = sum.inTokens + sum.outTokens;

    // 窗口取模型配置；没有配置就明确返回 null，绝不猜一个 128K
    const conv = convId ? store.getConversation(convId) : null;
    const modelId = (conv && conv.model) || (usageEvents.length && (usageEvents[usageEvents.length - 1].data || {}).model) || null;
    const contextWindow = modelContextWindow(modelId);

    const activity = events
      .filter(e => e.type === 'tool_call' || e.type === 'tool_result' || e.type === 'approval')
      .slice(-12).reverse()
      .map(e => ({
        at: e.at,
        type: e.type,
        name: (e.data || {}).tool || (e.data || {}).name || (e.data || {}).hit || e.type,
        status: (e.data || {}).status || null,
        durationMs: (e.data || {}).durationMs || null,
      }));

    const statusEvents = events.filter(e => e.type === 'status');
    const lastStatus = statusEvents.length ? statusEvents[statusEvents.length - 1].data.status : (conv && conv.status) || null;

    const gw = readGatewayUsage();
    const gateway = {
      calls: gw.length,
      inTokens: gw.reduce((a, r) => a + (Number(r.inTokens) || 0), 0),
      outTokens: gw.reduce((a, r) => a + (Number(r.outTokens) || 0), 0),
      cost: gw.reduce((a, r) => a + (Number(r.cost) || 0), 0),
      lastAt: gw.length ? gw[gw.length - 1].ts : null,
      estimated: gw.filter(r => r.estimated).length,
      costConfigured: gw.some(r => (Number(r.costPerM) || 0) > 0 || (Number(r.costPerMOut) || 0) > 0),
    };

    return {
      convId: convId || null,
      hasRealUsage: realUsageEvents.length > 0,
      estimatedCalls,
      usage: sum,
      totalTokens,
      contextWindow,
      // 没有真实 usage 或没有配置窗口时，占比为 null（前端显示「—」，不画环）
      contextPct: (realUsageEvents.length && contextWindow) ? Math.min(100, Math.round(totalTokens / contextWindow * 1000) / 10) : null,
      model: modelId,
      messageCount: events.filter(e => e.type === 'message').length || (conv && conv.messages ? conv.messages.length : 0),
      toolCalls: events.filter(e => e.type === 'tool_call').length,
      approvals: events.filter(e => e.type === 'approval').length,
      status: lastStatus,
      activity,
      gateway,
      timeline: events.slice(-200).map(e => ({ id: e.id, at: e.at, type: e.type, runId: e.runId, actor: e.actor, data: e.data })),
    };
  }

  function getTimeline(convId, opts) {
    return eventBus.query({ convId, ...(opts || {}) });
  }

  return {
    getSessionId, setSessionId,
    forkConversation, exportConversation,
    getInsights, getTimeline, readGatewayUsage,
    eventBus,
  };
};
