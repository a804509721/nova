// ============================================================
// Nova — LLM 流式对话模块（网关出站层）
// 调用任意 OpenAI 兼容 /chat/completions 端点（SSE 流式）
// 支持多渠道负载均衡：同一模型挂多个渠道(channels)，某渠道
//   429 / 5xx / 网络错误 / 超时 时自动切下一个渠道重试（容灾）
// 每次调用采集用量(onUsage)供「用量/价格统计」使用
// ============================================================
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

module.exports = function createLlm(config) {
  // 用量日志(悲观追加落盘)：gateway-usage.jsonl，每行一条调用记录，供「用量/价格统计」看板
  const usageFile = path.join(config && config.dataDir ? config.dataDir : path.join(__dirname, '..', '..', '..', 'data'), 'gateway-usage.jsonl');
  function logUsage(rec) {
    try { fs.appendFileSync(usageFile, JSON.stringify(rec) + '\n'); } catch (e) { try { fs.appendFileSync(path.join('/tmp', 'gateway-usage.jsonl'), JSON.stringify(rec) + '\n'); } catch {} }
  }
  // provider 未返回 usage 时的兜底推算；记录里会标 estimated:true，不冒充真实 token
  function approxTokens(s) {
    const n = String(s || '').length;
    return Math.round(n / 2);
  }

  // 单渠道一次流式请求
  // 成功 resolve({ in, out, latency })，失败 reject(err with .status/.code)
  function chatOnce(ch, modelId, messages, onDelta) {
    return new Promise((resolve, reject) => {
      const model = ch.model || modelId;
      // 显式索取真实 usage；不兼容的端点用 NOVA_LLM_INCLUDE_USAGE=0 关掉。
      const bodyObj = { model, messages, stream: true };
      if (process.env.NOVA_LLM_INCLUDE_USAGE !== '0') bodyObj.stream_options = { include_usage: true };
      const body = JSON.stringify(bodyObj);
      const url = String(ch.baseUrl || '').replace(/\/$/, '') + '/chat/completions';
      const isHttps = url.startsWith('https:');
      const lib = isHttps ? https : http;
      let outChars = 0, got = 0, tokensOut = 0, providerUsage = null;
      const t0 = Date.now();
      let req;
      try {
        req = lib.request(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + ch.apiKey,
            'Accept': 'text/event-stream',
            'Content-Length': Buffer.byteLength(body),
          },
        }, res => {
          if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
            let ebuf = '';
            res.on('data', d => { ebuf += d; });
            res.on('end', () => {
              const e = new Error('HTTP ' + res.statusCode + ': ' + String(ebuf || '').slice(0, 180));
              e.status = res.statusCode;
              e.code = 'HTTP_' + res.statusCode;
              reject(e);
            });
            return;
          }
          let buf = '';
          let billedCost = null;  // 网关实付金额（人民币）：中转站直接在 chunk 顶层给 cost_cny
          let traceId = null;
          res.setEncoding('utf8');
          res.on('data', chunk => {
            buf += chunk;
            got += chunk.length;
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (payload === '[DONE]') break;
              try {
                const j = JSON.parse(payload);
                if (j.usage) providerUsage = j.usage;
                if (j.cost_cny !== undefined && j.cost_cny !== null) billedCost = +j.cost_cny;
                if (j.trace_id) traceId = j.trace_id;
                const delta = j.choices && j.choices[0] && j.choices[0].delta;
                if (delta && delta.content) { onDelta(delta.content); outChars += delta.content.length; }
              } catch {}
            }
          });
          res.on('end', () => {
            const real = !!(providerUsage && (providerUsage.prompt_tokens !== undefined || providerUsage.input_tokens !== undefined));
            resolve({
              in: real ? (providerUsage.prompt_tokens ?? providerUsage.input_tokens) : approxTokens(messages.map(m => m.content).join('')),
              out: real ? (providerUsage.completion_tokens ?? providerUsage.output_tokens) : approxTokens(outChars),
              chars: outChars, latency: Date.now() - t0,
              estimated: !real, usageSource: real ? 'provider' : 'approx',
              costCny: billedCost, traceId,
            });
          });
          res.on('error', err => { err.code = err.code || 'STREAM_ERR'; reject(err); });
        });
        req.setTimeout(120000, () => { const e = new Error('LLM 请求超时(120s)'); e.code = 'ETIMEDOUT'; req.destroy(e); });
        req.on('error', err => { err.code = err.code || 'REQ_ERR'; reject(err); });
        req.write(body);
        req.end();
      } catch (e) {
        e.code = e.code || 'SEND_ERR';
        reject(e);
      }
    });
  }

  // 是否可触发容灾切换的错误类型
  function retriable(e) {
    if (!e) return false;
    const st = e.status;
    if (st && (st === 429 || st >= 500)) return true;
    // 订阅/鉴权类 400/401/403：换渠道（另一把 key）可能就好，允许容灾
    const msg = String((e.body && (e.body.message || e.body.error)) || e.message || '');
    if (st === 401 || st === 403) return true;
    if (st === 400 && /InvalidSubscription|subscription|quota/i.test(msg)) return true;
    const c = e.code || '';
    return /(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|STREAM_ERR|SEND_ERR|REQ_ERR)/.test(c);
  }

  // modelCfg: { id, model, baseUrl, apiKey, channels? }
  //   channels: [{ baseUrl, apiKey, model, costPerM, costPerMOut }]（负载均衡）
  // messages: [{role, content}, ...]
  // onDelta: (text)=>void
  // onUsage: (usage)=>void，{ model, channelIdx, baseUrl, in, out, latency, fallback, costPerM, costPerMOut, cost }
  function streamOpenAIChat(modelCfg, messages, onDelta, onUsage) {
    return new Promise((resolve, reject) => {
      const channels = (Array.isArray(modelCfg.channels) && modelCfg.channels.length)
        ? modelCfg.channels
        : [{ baseUrl: modelCfg.baseUrl, apiKey: modelCfg.apiKey, model: modelCfg.model, costPerM: modelCfg.costPerM || 0, costPerMOut: modelCfg.costPerMOut || 0 }];
      const modelId = modelCfg.id;
      let lastErr = null;
      let tried = 0;

      (function attempt(k) {
        const ch = channels[k];
        chatOnce(ch, modelId, messages, onDelta).then(stat => {
          // 成功 → 记录用量并落盘
          const localCost = ((stat.in / 1e6) * (ch.costPerM || 0)) + ((stat.out / 1e6) * (ch.costPerMOut || 0));
          // 网关回报的实付金额优先；拿不到才退回本地价目表，且标明来源，不冒充真实扣费
          const cost = stat.costCny != null ? stat.costCny : localCost;
          const rec = { ts: Date.now(), model: ch.model || modelId, stream: true, channelIdx: k, baseUrl: ch.baseUrl, bytes: stat.chars || 0, inTokens: stat.in, outTokens: stat.out, latency: stat.latency, fallback: k > 0, cost: +cost.toFixed(6), costCny: stat.costCny != null ? +stat.costCny.toFixed(6) : null, costSource: stat.costCny != null ? 'gateway' : 'local', localCost: +localCost.toFixed(6), traceId: stat.traceId || null, costPerM: ch.costPerM || 0, costPerMOut: ch.costPerMOut || 0, estimated: !!stat.estimated, usageSource: stat.usageSource || 'approx' };
          logUsage(rec);
          if (onUsage) onUsage(rec);
          resolve();
        }).catch(err => {
          lastErr = err;
          tried++;
          const goFallback = retriable(err) && k + 1 < channels.length;
          if (goFallback) {
            console.log(`[nova] 渠道[${k}](${String(ch.apiKey || '').slice(-4)})失败→切渠道[${k + 1}]: ${err.message}`);
            attempt(k + 1);
          } else {
            reject(err);
          }
        });
      })(0);
    });
  }

  return { streamOpenAIChat };
};