// ============================================================
// 知行 — 模型池服务
// 管理 models.json：加载（环境变量 key 优先）、保存、按 id 查询
// 依赖注入：factory(config) → modelsService
// ============================================================
const fs = require('fs');
const path = require('path');

module.exports = function createModelsService(config) {
  let MODELS = [];

  // 从 models.json 加载；envKey 命中的 key 用环境变量里的值覆盖
  function loadModels() {
    const cfgPath = config.modelsFile;
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      MODELS = (cfg.models || []).map(m => {
        const envKey = m.envKey || (m.id ? m.id.toUpperCase() + '_API_KEY' : '');
        if (envKey && process.env[envKey]) m = { ...m, apiKey: process.env[envKey] };
        if (!m.baseUrl && m.envBaseUrl && process.env[m.envBaseUrl]) m = { ...m, baseUrl: process.env[m.envBaseUrl] };
        // type=openai 且 baseUrl 为空时给 DeepSeek 默认端点
        if (m.type === 'openai' && !m.baseUrl && m.id === 'deepseek') m = { ...m, baseUrl: 'https://api.deepseek.com/v1' };
        // 归一化渠道: 网关多渠道 channels[] (每项 {baseUrl,apiKey,model?}); 无 channels 时退化为单渠道
        if (m.type === 'openai') {
          const chans = Array.isArray(m.channels) && m.channels.length ? m.channels : [{ baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model }];
          m.channels = chans.map(ch => ({
            baseUrl: ch.baseUrl || m.baseUrl,
            apiKey: ch.apiKey || (m.apiKey || ''),
            model: ch.model || m.model,
            costPerM: +(ch.costPerM || m.costPerM || 0),   // 每百万输入 token 费用(元)
            costPerMOut: +(ch.costPerMOut || m.costPerMOut || 0) // 每百万输出 token 费用(元)
          }));
        }
        return m;
      });
    } catch (e) {
      console.log('[nova] models.json 加载失败:', e.message);
      MODELS = [];
    }
  }
  loadModels();

  // 热加载：models.json 变更自动生效，agent 改配置无需重启工作台
  let reloadTimer = null;
  try {
    fs.watch(config.modelsFile, { persistent: false }, () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        const before = MODELS.map(m => m.id).join(',');
        loadModels();
        const after = MODELS.map(m => m.id).join(',');
        if (before !== after) console.log('[nova] 模型池热更新:', after || '(空)');
        else console.log('[nova] models.json 已热加载');
      }, 300);
    });
  } catch (e) { console.log('[nova] models.json 监听失败(不影响启动):', e.message); }

  // 保存全量模型列表到 models.json
  function saveModels(list) {
    fs.writeFileSync(config.modelsFile, JSON.stringify({ models: list }, null, 2));
  }

  // 按 id 查找模型
  function findModel(id) {
    return MODELS.find(m => m.id === id);
  }

  // 公开列表（前端新建会话选择器用，不含密钥/接口）
  function listPublic() {
    return MODELS.map(m => ({ id: m.id, name: m.name, canChat: m.canChat, canAgent: m.canAgent, canImage: !!m.canImage, group: m.group || '' }));
  }

  // 配置列表（设置页用，apiKey 打码）
  function listConfig() {
    return MODELS.map(m => ({ ...m, apiKey: m.apiKey ? '••••' + String(m.apiKey).slice(-4) : '' }));
  }

  return { loadModels, saveModels, findModel, listPublic, listConfig };
};