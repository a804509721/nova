// Webhook 入口：外部系统（脚本 / n8n / 表单 / 告警）推一句话进来，落到指定会话并跑一轮。
//
// 设计取舍：
//   - 自己带令牌（data/hooks.json 里的 hookToken），不走外壳 authToken —— 否则每个外部
//     系统都得持有工作台主令牌，漏一个就等于把整台机器交出去。
//   - 立即返回 { ok, convId }，回复异步落到会话里（长任务不可能同步等）。
//   - 复用渠道那套"虚拟连接"：agents.startRun 需要一个 ws，这里给一个只记录不发送的假 ws，
//     前端照常能看到这轮的流式过程（广播）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createHooks({ config, store, models, agents, log }) {
  const dir = path.join(config.dataDir, 'channels');
  const file = path.join(dir, 'hooks.json');
  const say = (m) => { try { (log || console.log)('[hooks] ' + m); } catch {} };

  function readCfg() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
  }
  function writeCfg(v) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(v, null, 2));
      try { fs.chmodSync(file, 0o600); } catch {}
    } catch (e) { say('写配置失败：' + e.message); }
  }
  // 第一次调用时生成令牌并落盘（0600），之后稳定不变
  function token() {
    const cfg = readCfg();
    if (cfg.token) return cfg.token;
    cfg.token = crypto.randomBytes(16).toString('hex');
    writeCfg(cfg);
    say('已生成 webhook 令牌（data/channels/hooks.json）');
    return cfg.token;
  }

  // 纯函数：路径 + 配置 → 是否放行（单独抽出来是为了能单测，不用起 HTTP）
  function checkToken(given) {
    const want = String(readCfg().token || '');
    if (!want || !given) return false;
    const a = Buffer.from(String(given));
    const b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // 把一条外部消息送进会话并跑一轮；返回会话 id（缺省时新建"Webhook · xxx"会话）
  function deliver({ prompt, convId, title }) {
    const text = String(prompt || '').trim();
    if (!text) return { ok: false, error: 'prompt 不能为空' };
    let cid = convId || null;
    if (cid) {
      const c = store.getConversation(cid);
      if (!c) return { ok: false, error: '会话不存在：' + cid };
    } else {
      const c = store.createConversation(title || ('Webhook · ' + text.slice(0, 16)));
      cid = c && c.id;
      if (!cid) return { ok: false, error: '会话创建失败' };
      try { store.setConversationMeta(cid, { channel: 'webhook' }); } catch {}
    }
    // 假 ws：run 的输出靠广播进前端，这里只收集文本，避免流式回调抛错
    const fakeWs = {
      readyState: 1,
      __virtual: true,
      __channel: 'webhook',
      buf: '',
      send(raw) {
        try {
          const ev = JSON.parse(raw);
          if (!ev || (ev.convId && ev.convId !== cid)) return;
          if (ev.type === 'delta' && ev.text) this.buf += ev.text;
        } catch {}
      },
    };
    // 执行器与微信通道同一套：优先 nova-kernel，没有就退到第一个可用配置
    let modelCfg = null;
    try { modelCfg = models.findModel('nova-kernel') || (models.listPublic() || [])[0]; } catch {}
    if (!modelCfg) return { ok: false, error: '没有可用执行器' };
    try {
      store.appendMessage(cid, { role: 'user', content: text, at: Date.now(), model: modelCfg.id, mode: 'webhook' });
    } catch {}
    try {
      agents.startRun(fakeWs, modelCfg, text, cid, []);
    } catch (e) {
      return { ok: false, error: '启动失败：' + e.message };
    }
    say('收到外部消息 → conv=' + cid + '（' + text.length + ' 字）');
    return { ok: true, convId: cid };
  }

  return { token, checkToken, deliver, file };
}

module.exports = { createHooks };
