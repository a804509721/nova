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
const PRESETS = {
  deepseek: {
    id: 'nova-kernel', name: 'Nova 内核 (DeepSeek)', type: 'nova-kernel',
    baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat',
    group: '本地', canChat: false, canAgent: true, contextWindow: 131072,
    desc: '仓库自带 Python 内核，支持编辑后自动校验', needsKey: true, recommended: true,
  },
  proxy: {
    id: 'nova-kernel', name: 'Nova 内核 (中转站)', type: 'nova-kernel',
    baseUrl: '', model: '', group: '本地', canChat: false, canAgent: true,
    contextWindow: 131072, desc: '自定义接口地址与模型名', needsKey: true, custom: true,
  },
  openai: {
    id: 'nova-kernel', name: 'Nova 内核 (OpenAI)', type: 'nova-kernel',
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
    group: '本地', canChat: false, canAgent: true, contextWindow: 128000,
    desc: 'OpenAI 官方接口', needsKey: true,
  },
  ollama: {
    id: 'nova-kernel', name: 'Nova 内核 (本地 Ollama)', type: 'nova-kernel',
    baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b',
    group: '本地', canChat: false, canAgent: true, contextWindow: 32768,
    desc: '本机 Ollama，不用 API Key', needsKey: false,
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

  // 是否已有可用模型：看磁盘原始配置（models.listConfig 返回所有条目，含打码 key）
  function hasUsableModel() {
    try {
      const raw = JSON.parse(fs.readFileSync(config.modelsFile, 'utf8'));
      const list = Array.isArray(raw.models) ? raw.models : [];
      return list.some(m => m && (m.canChat || m.canAgent) && (m.apiKey || m.type === 'ollama' || m.type === 'nova-kernel' && m.baseUrl));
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
      marker: marker.done ? { at: marker.at, how: marker.how } : null,
      presets: Object.keys(PRESETS).map(k => {
        const p = PRESETS[k];
        return { key: k, name: p.name, desc: p.desc, needsKey: p.needsKey, custom: !!p.custom, recommended: !!p.recommended };
      }),
    };
  }

  // POST：测临时配置（不落盘）——引导第 1 步必填的"测通才能下一步"
  async function test(body) {
    if (readMarker().done) return { ok: false, error: '引导已完成' };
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
    if (readMarker().done) return { ok: true, written: [], already: true }; // 幂等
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
    }
    // 1. 模型：只有当前没有可用模型时才写，避免覆盖已有配置
    if (modelCfg && !hasUsableModel()) {
      // saveModels 走全量替换；这里磁盘本来就没有模型，直接写单条清单
      fs.mkdirSync(path.dirname(config.modelsFile), { recursive: true });
      fs.writeFileSync(config.modelsFile, JSON.stringify({ models: [modelCfg] }, null, 2));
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
