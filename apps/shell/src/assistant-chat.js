// ============================================================
// Nova 桌面助手 · 轻量问答 + 动作意图端点
// 独立模块：收消息 → 调模型 → 回 { reply, action }。
// 纯聊天（answer 态），不进 agent 循环、不挂工具。
// 动作意图是给前端的「表演指令」：打开某个功能视图 / 画示意图；
// 由前端解析 [[ACTION:...]] 标记并执行，模型本身不碰任何系统。
// ============================================================
module.exports = function createAssistantChat({ config, models, llm: injectedLlm }) {
  let llm = injectedLlm;
  if (!llm) {
    try { llm = require('./llm')(config); } catch (e) { console.log('[assistant-chat] llm 初始化失败:', e.message); }
  }

  const SYSTEM = [
    '你是「Nova 桌面助手」，一位二次元科技感少女，服务于一位银行科管平台的开发工程师。',
    '',
    '说话规则：',
    '1. 简体中文，口语化、亲切、简短，一般 1-3 句话，不用 markdown 标题和列表。',
    '2. 不确定的事直说不确定，绝不编造事实、数字、承诺。',
    '3. 涉及 Nova、MCP、需求管理、DevOps、AI 编程要显得懂行。',
    '',
    '你能操作的动作（用户明确要求时才用；每次最多一个，放在回答最末尾单独一行）：',
    '- 打开功能：[[ACTION:open:视图名]]  视图名只能用这些英文：Chat,Tasks,Files,Library,Apps,Settings,Memory,Skills,Mcp,Usage,Canvas,Events,Runtime,Channels',
    '- 画示意图：把说好的话写完后，另起一行输出 [[ACTION:draw:<svg>...</svg>]]。',
    '  SVG 硬要求：以 <svg viewBox="0 0 400 240" xmlns="http://www.w3.org/2000/svg"> 开头；',
    '  只用 rect/circle/ellipse/line/polyline/polygon/path/text 这几个标签，每个图元加 stroke 或 fill；',
    '  配色用科技蓝(#5ce0ff/#2f7ef7)+浅底，文字用中文；不要 script/style/foreignObject。',
    '',
    '若用户没要求打开功能或画图，就正常聊天，不要输出任何 [[ACTION:...]] 标记。',
  ].join('\n');

  function pickModel() {
    let m = null;
    try { m = models.findModel('nova-kernel'); } catch {}
    if (!m) {
      try {
        const cfg = models.listConfig() || [];
        const first = cfg.find(x => x.canChat) || cfg[0];
        if (first) m = models.findModel(first.id);
      } catch {}
    }
    return m;
  }

  function normMessages(input) {
    const out = [];
    const arr = Array.isArray(input) ? input : [];
    for (const item of arr.slice(-8)) {
      const role = item && item.role === 'assistant' ? 'assistant' : 'user';
      let content = item && typeof item.content === 'string' ? item.content.slice(0, 2000) : '';
      // 历史里已有的动作标记剥掉，别让模型模仿上一轮的 SVG 刷屏
      content = content.replace(/\[\[ACTION:[\s\S]*?\]\]/g, '').trim();
      if (content) out.push({ role, content });
    }
    return out.length ? out : [{ role: 'user', content: '你好' }];
  }

  // 从模型输出里抠出最后一个动作标记，剩下的当说话文本
  function parseReply(full) {
    let text = String(full || '').trim();
    let action = null;
    const all = [...text.matchAll(/\[\[ACTION:(open|draw):([\s\S]*?)\]\]/g)];
    if (all.length) {
      const last = all[all.length - 1];
      action = { type: last[1], value: last[2].trim() };
      text = text.replace(last[0], '').trim();
    }
    // 清洗可能残留的 markdown 围栏
    text = text.replace(/```[\s\S]*?```/g, '').trim() || '（好嘞）';
    return { reply: text.slice(0, 500), action };
  }

  return async function handleAssistantChat(req, res, body) {
    const json = (code, obj) => {
      if (res.writableEnded) return;
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(obj));
    };
    if (!llm) { json(503, { error: '模型通道未就绪' }); return; }
    const m = pickModel();
    if (!m) { json(404, { error: '没有可用的聊天模型，请先在设置里配置' }); return; }
    const channels = (Array.isArray(m.channels) && m.channels.length)
      ? m.channels
      : [{ baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, costPerM: m.costPerM || 0, costPerMOut: m.costPerMOut || 0 }];
    const modelCfg = { ...m, channels };
    const messages = [{ role: 'system', content: SYSTEM }, ...normMessages(body.messages)];

    let full = '';
    try {
      await llm.streamOpenAIChat(modelCfg, messages, d => { full += d; }, () => {});
      const { reply, action } = parseReply(full);
      json(200, { reply, action, model: m.id || m.model || '' });
    } catch (e) {
      console.log('[assistant-chat] 调用失败:', e && e.message);
      json(200, { error: '模型调用失败：' + String(e && e.message || e).slice(0, 160) });
    }
  };
};
