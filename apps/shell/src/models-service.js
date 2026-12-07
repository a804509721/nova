// ============================================================
// Nova — 模型池服务
// 管理 models.json：加载（内存密钥表优先）、保存、按 id 查询
// 依赖注入：factory(config) → modelsService
// ============================================================
const fs = require('fs');
const path = require('path');

// 当前阶段：所有任务只交给 Nova 内核执行（集中打磨内核能力）。
// 其余执行器条目仍完整保留在 models.json 里，只是运行时不再被当作
// 「可派单目标」暴露，也不会被任何入口选中；纯对话模型继续当推理后端。
// 想恢复多执行器：把 ONLY_NOVA 改成 false 即可，配置文件不用动。
const ONLY_NOVA = true;
const ACTIVE_EXECUTOR = 'nova-kernel';
const EXECUTOR_TYPES = new Set(['codex', 'hermes', 'dsh', 'node', 'nova-kernel', 'devagent']);

function executorView(m) {
  if (!ONLY_NOVA || !m || m.id === ACTIVE_EXECUTOR) return m;
  // 远程节点是单执行器策略的唯一例外：它不引入新的本地执行器，
  // 只是把任务转发到另一台机器上的 Nova/agent 节点（用户明确要的「控制别的客户端」）。
  // 保留它的 canAgent/canChat，让它在选择器里可选、可派单。
  if (m.type === 'node') return m;
  // canChat 也要一起关掉：否则这些执行器会退化成「纯对话模型」，
  // 被后台任务 / 编排大脑挑走，等于换了个入口绕过单执行器策略。
  if (EXECUTOR_TYPES.has(m.type)) return { ...m, canAgent: false, canChat: false };
  return m;
}

module.exports = function createModelsService(config) {
  let MODELS = [];
  const secrets = config.envSecrets || {};

  function secret(name) {
    if (!name) return '';
    return process.env[name] || secrets[name] || '';
  }

  // 从 models.json 加载；envKey 命中的 key 用内存密钥表 / 环境变量覆盖
  function loadModels() {
    const cfgPath = config.modelsFile;
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      MODELS = (cfg.models || []).map(m => {
        const envKey = m.envKey || (m.id ? m.id.toUpperCase() + '_API_KEY' : '');
        const key = secret(envKey);
        if (key) m = { ...m, apiKey: key };
        const baseFromEnv = secret(m.envBaseUrl);
        if (!m.baseUrl && baseFromEnv) m = { ...m, baseUrl: baseFromEnv };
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

  // 首次启动时 models.json 还不存在（引导页写完才有）。fs.watch 对不存在的文件
  // 会直接抛 ENOENT，那时只剩"监听失败(不影响启动)"一行日志，之后再也不会监听 ——
  // 于是引导页刚填完 key，内存里的模型池还是空的，用户发的第一句话必然失败：
  // 「内核进程意外退出」，必须关掉重开才好。这里先落一个空配置把文件建出来。
  try {
    if (!fs.existsSync(config.modelsFile)) {
      fs.mkdirSync(path.dirname(config.modelsFile), { recursive: true });
      fs.writeFileSync(config.modelsFile, JSON.stringify({ models: [] }, null, 2), 'utf8');
    }
  } catch (e) { console.log('[nova] models.json 预建失败:', e.message); }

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

  // 打码：设置页返回给浏览器的任何密钥字段都不能是明文
  const MASK = '••••';
  function mask(v) {
    const s = String(v || '');
    return s ? MASK + s.slice(-4) : '';
  }
  function isMasked(v) { return typeof v === 'string' && v.startsWith(MASK); }

  // 保存全量模型列表。设置页回传的是打过码的 key，原样写回会把真 key 覆盖掉，
  // 所以遇到打码值一律沿用内存里的旧值。
  function saveModels(list) {
    const oldById = new Map(MODELS.map(m => [m.id, m]));
    const restored = (Array.isArray(list) ? list : []).map(m => {
      const old = oldById.get(m && m.id);
      const next = { ...m };
      if (isMasked(next.apiKey)) next.apiKey = old ? old.apiKey : '';
      if (Array.isArray(next.channels)) {
        next.channels = next.channels.map((ch, i) => {
          const c = { ...ch };
          if (isMasked(c.apiKey)) c.apiKey = (old && old.channels && old.channels[i]) ? old.channels[i].apiKey : '';
          return c;
        });
      }
      return next;
    });
    fs.writeFileSync(config.modelsFile, JSON.stringify({ models: restored }, null, 2));
    loadModels();
  }

  // 按 id 查找模型（走执行器策略视图，派单方拿不到被停用的执行器）
  function findModel(id) {
    return executorView(MODELS.find(m => m.id === id));
  }

  // 公开列表（前端新建会话选择器用，不含密钥/接口）
  function listPublic() {
    return MODELS.map(executorView).map(m => ({ id: m.id, name: m.name, canChat: m.canChat, canAgent: m.canAgent,
      canImage: !!m.canImage, group: m.group || '',
      contextWindow: Number(m.contextWindow) || null,
      costConfigured: !!(Number(m.costPerM) || Number(m.costPerMOut)) }));
  }

  // 配置列表（设置页用，apiKey 与 channels[].apiKey 全部打码）
  // 这里返回**磁盘原始配置**，故意不套 executorView：设置页要能改回多执行器，
  // 且点保存时不能把运行时的「暂不派单」状态写回 models.json。
  function listConfig() {
    return MODELS.map(m => ({
      ...m,
      apiKey: mask(m.apiKey),
      ...(Array.isArray(m.channels) ? { channels: m.channels.map(ch => ({ ...ch, apiKey: mask(ch.apiKey) })) } : {}),
    }));
  }

  return { loadModels, saveModels, findModel, listPublic, listConfig };
};
