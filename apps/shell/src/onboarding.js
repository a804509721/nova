'use strict';
// ============================================================
// Nova — 首次启动引导
//
// 为什么需要：新用户拿到仓库（models.json 在 .gitignore 里）双击进来，
// 模型列表是空的 → 聊天框发不出消息 → 对着空界面发懵。引导只解决
// "不知道该配什么、去哪配"，不拦路、不强迫、跳过就永远不再出现。
//
// 三件事，对应三段磁盘状态：
//   1. 模型：models.json 里有没有 canChat/canAgent 的模型
//   2. 称呼：USER.md（怎么称呼用户）/ SOUL.md（AI 叫什么、什么风格）
//   3. 标记：data/first-run-done.json —— 跳过或完成后都不再弹
//
// 依赖注入：factory({ config, models, llm, saveIdentity, osHomedir, currentProjectRoot })
// ============================================================
const fs = require('fs');
const path = require('path');

// 预设只暴露必要字段：普通用户不该理解 baseUrl / contextWindow 这些概念。
// 选中"中转站"才展开那两个框。
// name 是纯展示字段，只写供应商名。之前每个都叫「Nova 内核 (XXX)」，
// 是因为 id 必须是 nova-kernel（ws-handler 派单时 findModel('nova-kernel')
// 按 id 精确匹配），写的人顺手把内部实现名带进了界面。
// 但新人根本不需要知道执行器叫什么——他选的是「用哪家模型」。
// 同理 desc 只说这家的特点，不说内核能力（自动校验是内核的，选哪家都有）。
// tier: 'main' 默认露出，'more' 折进「其它选项」，避免一上来六张卡压人。
const PRESETS = {
  deepseek: {
    id: 'nova-kernel', name: 'DeepSeek', type: 'nova-kernel',
    baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat',
    group: '本地', canChat: false, canAgent: true, contextWindow: 131072,
    desc: '国内直连，注册就能用，价格低', needsKey: true, recommended: true, tier: 'main',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  huoshan: {
    id: 'nova-kernel', name: '火山方舟', type: 'nova-kernel',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', model: 'ark-code-latest',
    group: '本地', canChat: false, canAgent: true, contextWindow: 131072,
    desc: '字节 coding 专用端点，长上下文', needsKey: true, tier: 'main',
    keyUrl: 'https://console.volcengine.com/ark',
  },
  ollama: {
    id: 'nova-kernel', name: '本地 Ollama', type: 'nova-kernel',
    baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b',
    group: '本地', canChat: false, canAgent: true, contextWindow: 32768,
    desc: '跑在自己电脑上，不用 key、不联网', needsKey: false, tier: 'main',
    keyUrl: 'https://ollama.com/download',
  },
  glm: {
    id: 'nova-kernel', name: '智谱 GLM', type: 'nova-kernel',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6',
    group: '本地', canChat: false, canAgent: true, contextWindow: 131072,
    desc: '国内直连，有免费额度', needsKey: true, tier: 'more',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  },
  proxy: {
    id: 'nova-kernel', name: '自定义接口', type: 'nova-kernel',
    baseUrl: '', model: '', group: '本地', canChat: false, canAgent: true,
    contextWindow: 131072, desc: '自己的中转站、私有网关或内网模型', needsKey: true, custom: true, tier: 'more',
  },
  openai: {
    id: 'nova-kernel', name: 'OpenAI', type: 'nova-kernel',
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
    group: '本地', canChat: false, canAgent: true, contextWindow: 128000,
    desc: '官方接口，需要能访问外网', needsKey: true, tier: 'more',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
};

module.exports = function createOnboarding({ config, models, llm, saveIdentity, osHomedir, currentProjectRoot }) {
  const markerFile = path.join(config.dataDir, 'first-run-done.json');

  function readMarker() {
    try {
      const d = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      return { done: !!d.done, at: d.at || '', how: d.how || '' };
    } catch { return { done: false, at: '', how: '' }; }
  }

  function writeMarker(how) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(markerFile, JSON.stringify({ done: true, at: new Date().toISOString(), how }, null, 2));
  }

  // 不用「baseUrl 是本地地址就算可用」来放宽：models.example.json 里
  // minimax 指向 127.0.0.1:8765、ollama 指向 11434，都是没有真服务在跑的占位条目，
  // 一放宽就会把引导永久挡住。判定只认「有没有真 key」——Ollama 用户在引导里
  // 选 ollama（不需要 key）测通后写 marker，同样不会反复弹。

  function hasRealKey(v) {
    const s = String(v || '').trim();
    return !!s && !s.startsWith('••••'); // 打码值不算真 key
  }

  // 环境变量里已经给了 key 也算可用（~/.hermes/.env 的 DEEPSEEK_API_KEY 等）。
  // 否则这类用户每次启动都被引导弹一次 —— marker 只有走完/跳过才写。
  function envKeyOf(m) {
    const name = m && (m.envKey || (m.id ? String(m.id).toUpperCase() + '_API_KEY' : ''));
    if (!name) return '';
    return process.env[name] || (config.envSecrets && config.envSecrets[name]) || '';
  }

  // 是否已有可用模型：看磁盘原始配置（含打码 key，打码值不算真 key）
  function hasUsableModel() {
    try {
      const raw = JSON.parse(fs.readFileSync(config.modelsFile, 'utf8'));
      const list = Array.isArray(raw.models) ? raw.models : [];
      return list.some(m => {
        if (!m || !(m.canChat || m.canAgent)) return false;
        if (hasRealKey(m.apiKey) || hasRealKey(envKeyOf(m))) return true;
        const chans = Array.isArray(m.channels) ? m.channels : [];
        return chans.some(ch => ch && hasRealKey(ch.apiKey));
      });
    } catch { return false; }
  }

  // GET：前端据此决定要不要铺引导卡片。done=true 或已有模型 → 不铺。
  function status() {
    const marker = readMarker();
    const hasModel = hasUsableModel();
    return {
      done: marker.done || hasModel, // 已经能用就别再弹（比如老用户升级上来）
      skipped: marker.how === 'skip',
      hasModel,
      hasConfigFile: fs.existsSync(config.modelsFile),
      marker: marker.done ? { at: marker.at, how: marker.how } : null,
      presets: Object.keys(PRESETS).map(k => {
        const p = PRESETS[k];
        return {
          key: k, name: p.name, desc: p.desc, needsKey: p.needsKey,
          custom: !!p.custom, recommended: !!p.recommended, keyUrl: p.keyUrl || '',
          defaultModel: p.model || '',
          tier: p.tier || 'main', // main 默认露出，more 折进「其它选项」
        };
      }),
    };
  }

  // POST：测临时配置（不落盘）——引导第 1 步必填的"测通才能下一步"
  async function test(body) {
    // 不再因为"引导已完成"就拒绝：设置页里想复测同一份配置是正当操作，
    // 报「引导已完成」只会让人以为测不了。
    const preset = PRESETS[body.preset] || PRESETS.proxy;
    const cfg = {
      ...preset,
      baseUrl: body.baseUrl || preset.baseUrl,
      model: body.model || preset.model,
      apiKey: body.apiKey || '',
    };
    if (!cfg.baseUrl || !cfg.model) return { ok: false, error: '接口地址和模型名不能为空' };
    if (preset.needsKey && !cfg.apiKey) return { ok: false, error: '请先填 API Key' };
    if (!llm) return { ok: false, error: '网关未启用' };
    // 单渠道直连，绕过 models.json（模型还没落盘）
    const probe = { ...cfg, channels: [{ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model }] };
    const t0 = Date.now();
    try {
      let out = '';
      await llm.streamOpenAIChat(probe, [{ role: 'user', content: 'ping' }], d => { out += d; });
      return { ok: true, latency: Date.now() - t0, model: cfg.model, hint: String(out).slice(0, 40) };
    } catch (e) {
      return { ok: false, error: e.message, latency: Date.now() - t0 };
    }
  }

  // POST：一次性完成 —— 写模型 + 身份 + 标记
  function complete(body) {
    // 幂等只对「真的已经配好」成立。跳过的人从主界面点「现在配置」回来补，
    // 标记里 done 已经是 true，如果无条件返回 already，走完引导什么都没写进去。
    if (readMarker().done && hasUsableModel()) return { ok: true, written: [], already: true };
    const written = [];
    // 先校验模型参数（即使已有模型也要校验，避免异常状态下静默跳过）
    let modelCfg = null;
    if (body.model && body.model.key) {
      const preset = PRESETS[body.model.key] || PRESETS.proxy;
      modelCfg = {
        id: 'nova-kernel',
        name: preset.name,
        type: 'nova-kernel',
        baseUrl: body.model.baseUrl || preset.baseUrl,
        model: body.model.model || preset.model,
        apiKey: body.model.apiKey || '',
        group: '本地',
        canChat: false,
        canAgent: true,
        contextWindow: preset.contextWindow || 131072,
        desc: preset.desc || '',
      };
      if (preset.custom && (!modelCfg.baseUrl || !modelCfg.model)) {
        return { ok: false, error: '中转站需要填接口地址和模型名' };
      }
      // 兜底：前端曾经因为输入框被重绘销毁而提交空 key，服务端照存不误，
      // 结果是引导"完成"了、第一句话就报错，比当场拒绝更难查。
      if (preset.needsKey && !String(modelCfg.apiKey || '').trim()) {
        return { ok: false, error: '「' + preset.name + '」需要填 API Key' };
      }
    }
    // 1. 模型：合并写入。已存在 models.json 时只替换 id=nova-kernel 那一条，
    // 其余条目（用户自己配的聊天模型、双 key 容灾渠道）原样保留。
    // 之前是全量覆盖成单条，走完引导等于把 example 里的模型全删了。
    if (modelCfg) {
      let list = [];
      try {
        const raw = JSON.parse(fs.readFileSync(config.modelsFile, 'utf8'));
        if (Array.isArray(raw.models)) list = raw.models;
      } catch { /* 文件不存在或坏了：从空清单开始 */ }
      const idx = list.findIndex(m => m && m.id === modelCfg.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...modelCfg }; // 保留原条目里的其它字段
      else list = [modelCfg, ...list];
      fs.mkdirSync(path.dirname(config.modelsFile), { recursive: true });
      fs.writeFileSync(config.modelsFile, JSON.stringify({ models: list }, null, 2));
      if (models && models.loadModels) models.loadModels();
      written.push(config.modelsFile);
    }

    // 2. 身份：拼 USER.md / SOUL.md，走已有的 saveIdentity（含 .bak + 原子写 + 体积限制）
    const parts = {};
    if (body.identity) {
      const call = String(body.identity.callMe || '').trim();
      const itsName = String(body.identity.itsName || '').trim();
      const style = String(body.identity.style || '').trim();
      if (call) parts.user = '请称呼我为 ' + call + '。\n';
      if (itsName || style) {
        const lines = [];
        if (itsName) lines.push('你叫 ' + itsName + '。');
        if (style) lines.push(style);
        parts.soul = lines.join('\n') + '\n';
      }
    }
    if (parts.user || parts.soul) {
      const r = saveIdentity({
        workspace: currentProjectRoot ? currentProjectRoot() : config.defaultProject,
        home: osHomedir ? osHomedir() : require('os').homedir(),
        scope: 'workspace',
        ...parts,
      });
      if (!r.ok) return { ok: false, error: r.error };
      written.push(...(r.written || []));
    }

    writeMarker('complete');
    return { ok: true, written };
  }

  function skip() {
    writeMarker('skip');
    return { ok: true };
  }

  return { status, test, complete, skip, PRESETS, markerFile };
};
