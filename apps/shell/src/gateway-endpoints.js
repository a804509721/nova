// ============================================================
// Nova — 对外 LLM 网关端点（octopus 式协议转换，二期）
// 在 Nova 主 HTTP server 上开标准 OpenAI / Anthropic 接口，
// 让 Hermes / codex / 任何 agent 把「Nova 模型池」当一个 LLM 网关用。
//   POST /v1/chat/completions   — OpenAI 兼容
//   POST /v1/messages           — Anthropic 兼容
// 复用 llm.streamOpenAIChat（多渠道负载均衡 + 容灾 + 用量统计全部自动生效）
// 鉴权：Authorization: Bearer <token>，token = GATEWAY_TOKEN || NOVA_TOKEN
// ============================================================
const crypto = require('crypto');

module.exports = function createGatewayEndpoints({ config, models, llm }) {
  // 网关令牌必须独立配置，绝不回退到网页 authToken（后者会注入前端 HTML）。
  const token = config.gatewayToken || '';

  if (!token) console.log('[nova-gw] 未设置 GATEWAY_TOKEN，网关端点将拒绝所有请求');

  // 从 Bearer / x-api-key 提取 token 并校验
  function checkAuth(req) {
    const h = req.headers || {};
    let t = '';
    if (h.authorization && /^Bearer\s+/i.test(h.authorization)) t = h.authorization.slice(7).trim();
    else if (h.authorization) t = h.authorization.trim(); // Anthropic 有时塞 bare token
    else if (h['x-api-key']) t = String(h['x-api-key']).trim();
    return t && t === token;
  }

  // 外部请求的 model 名 → Nova 模型配置
  // 匹配规则：①按 id 精确匹配 ②按任一渠道的 model 名匹配 ③兜底 canChat 第一个
  function resolveModel(modelName) {
    const name = String(modelName || '').trim();
    const all = models.listConfig ? models.listConfig() : (models.listPublic ? models.listPublic() : []);
    if (name) {
      const byId = all.find(m => m.id === name);
      if (byId && (byId.canChat !== false)) return byId;
      const byModel = all.find(m => {
        const chans = m.channels || [m];
        return chans.some(c => c.model === name || c.model === name.split('/').pop());
      });
      if (byModel) return byModel;
    }
    // 兜底：优先 huoshan，其次第一个 canChat 的 openai 型
    return all.find(m => m.id === 'huoshan') || all.find(m => m.canChat !== false && m.type === 'openai') || all[0];
  }

  // messages 归一为 OpenAI {role, content} 文本数组
  function normMessages(msgs, systemText) {
    const out = [];
    if (systemText) out.push({ role: 'system', content: String(systemText) });
    for (const m of msgs || []) {
      let content = m.content;
      if (Array.isArray(content)) {
        // Anthropic blocks: [{type:'text',text}, ...]；非 text 块忽略
        content = content.filter(b => b && b.type === 'text').map(b => String(b.text || '')).join('\n');
        if (m.content.some(b => b && (b.type === 'image' || (b.type === 'image_url')))) {
          content && (content = content + '\n[图片内容已省略（网关仅文本）]');
        }
      }
      const role = (m.role === 'assistant' || m.role === 'user' || m.role === 'system') ? m.role : 'user';
      out.push({ role, content: String(content == null ? '' : content) });
    }
    return out;
  }

  // ---- OpenAI /v1/chat/completions ----
  async function handleOpenAI(req, res, body) {
    if (!body || !Array.isArray(body.messages)) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: { message: 'messages 缺失或非法', type: 'invalid_request_error' } })); return; }
    const modelCfg = resolveModel(body.model);
    const messages = normMessages(body.messages, body.system);
    const wants = body.stream === true;
    const id = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
    const created = Math.floor(Date.now() / 1000);

    const buildChunk = (delta, finish) => JSON.stringify({
      id, object: 'chat.completion.chunk', created, model: body.model || modelCfg.id,
      choices: [{ index: 0, delta, finish_reason: finish || null }],
    });

    if (wants) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      let usageStats = null;
      let done = false;
      const ad = llm.streamOpenAIChat(modelCfg, messages, d => {
        if (done || res.writableEnded) return;
        res.write('data: ' + buildChunk({ content: d }) + '\n\n');
      }, u => { usageStats = u; })
        .then(() => {
          if (res.writableEnded) return;
          const u = usageStats || {};
          res.write('data: ' + buildChunk({}, 'stop') + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          done = true;
        })
        .catch(e => {
          if (res.writableEnded) return;
          res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model || modelCfg.id, choices: [{ index: 0, delta: {}, finish_reason: 'error' }] }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          done = true;
          console.log('[nova-gw] OpenAI 流式失败:', e.message);
        });
      // 客户端断开：尝试 abort（llm 请求仍会完成，无需强杀）
      req.on('close', () => { /* 保留连接完成写盘 */ });
      return;
    }

    // 非流式：聚合全部输出
    let full = '';
    let usageStats = null;
    try {
      await llm.streamOpenAIChat(modelCfg, messages, d => { full += d; }, u => { usageStats = u; });
      const u = usageStats || {};
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        id, object: 'chat.completion', created, model: body.model || modelCfg.id,
        choices: [{ index: 0, message: { role: 'assistant', content: full }, finish_reason: 'stop' }],
        usage: { prompt_tokens: u.inTokens || 0, completion_tokens: u.outTokens || 0, total_tokens: (u.inTokens || 0) + (u.outTokens || 0) },
      }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: e.message, type: 'upstream_error', code: e.code } }));
    }
  }

  // ---- Anthropic /v1/messages ----
  async function handleAnthropic(req, res, body) {
    if (!body || !Array.isArray(body.messages)) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'messages 缺失或非法' } })); return; }
    const modelCfg = resolveModel(body.model);
    const messages = normMessages(body.messages, body.system);
    const wants = body.stream === true;
    const id = 'msg_' + crypto.randomBytes(10).toString('hex');
    const model = body.model || modelCfg.id;

    if (wants) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } }) + '\n\n');
      res.write('event: content_block_start\ndata: ' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) + '\n\n');
      let accTokens = 0;
      llm.streamOpenAIChat(modelCfg, messages, d => {
        if (res.writableEnded) return;
        accTokens += Math.max(1, Math.round(String(d).length / 2));
        res.write('event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: d } }) + '\n\n');
      }, u => { accTokens = u.outTokens || accTokens; })
        .then(() => {
          if (res.writableEnded) return;
          res.write('event: content_block_stop\ndata: ' + JSON.stringify({ type: 'content_block_stop', index: 0 }) + '\n\n');
          res.write('event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: accTokens } }) + '\n\n');
          res.write('event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
          res.end();
        })
        .catch(e => {
          if (res.writableEnded) return;
          try { res.end(); } catch {}
          console.log('[nova-gw] Anthropic 流式失败:', e.message);
        });
      return;
    }

    // 非流式
    let full = '';
    let usageStats = null;
    try {
      await llm.streamOpenAIChat(modelCfg, messages, d => { full += d; }, u => { usageStats = u; });
      const u = usageStats || {};
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        id, type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text: full }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: u.inTokens || 0, output_tokens: u.outTokens || 0 },
      }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: e.message } }));
    }
  }

  // 供 http-routes 调用的统一入口；返回 true 表示已处理
  function route(req, res, urlPath, body) {
    if (!config.gatewayEnabled) return false;
    if (!checkAuth(req)) {
      if (urlPath === '/v1/chat/completions' || urlPath === '/v1/messages') {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: '无效的网关令牌' } }));
        return true;
      }
      return false;
    }
    if (urlPath === '/v1/chat/completions') { handleOpenAI(req, res, body); return true; }
    if (urlPath === '/v1/messages') { handleAnthropic(req, res, body); return true; }
    return false;
  }

  return { route, token };
};