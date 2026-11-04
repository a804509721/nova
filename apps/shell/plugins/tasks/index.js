// ============================================================
// Nova 插件 — 后台任务中心（tasks）
// 持久任务队列 + 后台常驻执行器：入队即返回，断网/切后台不丢。
// 接管：HTTP /api/tasks/* + WS 消息 type:'task'
// ============================================================
const createTaskService = require('./task-service');

module.exports = {
  name: 'tasks',
  version: '1.0.0',
  desc: '后台任务中心：持久队列，后台串行执行，进度广播 + 通知',

  init(ctx) {
    const { config, store, models, agents, llm, utils, broadcast } = ctx;
    return createTaskService({ config, store, models, agents, llm, broadcast });
  },

  routes: [
    {
      method: 'GET', path: '/api/tasks',
      async handler(req, res, { json, plugins }) { json(res, 200, plugins.tasks.listTasks()); },
    },
    {
      method: 'POST', path: '/api/tasks',
      async handler(req, res, { body, json, store, models, plugins }) {
        const mc = models.findModel(body.model) || models.findModel('huoshan') || models.findModel('codex');
        if (!mc) { json(res, 400, { error: '模型不存在' }); return; }
        const prompt = String(body.prompt || '').trim();
        if (!prompt) { json(res, 400, { error: 'prompt 不能为空' }); return; }
        const convId = (body.convId && store.getConversation(body.convId)) ? body.convId : store.createConversation().id;
        store.appendMessage(convId, { role: 'user', content: prompt, at: Date.now(), model: mc.id, mode: 'task' });
        const task = plugins.tasks.enqueue({ model: mc.id, prompt, convId });
        json(res, 200, task);
      },
    },
    {
      method: 'GET', prefix: '/api/tasks/',
      async handler(req, res, kit) {
        const { urlPath, method, json, store, plugins } = kit;
        const seg = urlPath.split('/').slice(3).filter(Boolean); // [id, action?]
        const id = seg[0], action = seg[1];
        if (!id) return false;
        const tasks = plugins.tasks;
        if (method === 'GET' && !action) {
          const t = tasks.getTask(id);
          if (!t) { json(res, 404, { error: 'not found' }); return; }
          json(res, 200, t);
          return;
        }
        if (method === 'DELETE' && !action) { tasks.remove(id); json(res, 200, { ok: true }); return; }
        if (method === 'POST' && action === 'cancel') { tasks.cancel(id); json(res, 200, { ok: true }); return; }
        if (method === 'POST' && action === 'retry') {
          const t = tasks.retry(id);
          if (!t) { json(res, 404, { error: 'not found' }); return; }
          json(res, 200, t);
          return;
        }
        return false;
      },
    },
  ],

  wsTypes: {
    // 提交后台任务：入队即返回，后台常驻执行器执行。签名 fn(msg, ws, ctx)
    task(msg, ws, ctx) {
      const { store, models, utils, plugins } = ctx;
      const findModel = id => models.findModel(id);
      const safeSend = utils.safeSend;
      const modelCfg = findModel(msg.model) || findModel('huoshan') || findModel('codex');
      if (!modelCfg) { safeSend(ws, { type: 'error', text: '模型不存在' }); return; }
      const prompt = (msg.prompt || '').trim();
      if (!prompt) return;
      const convId = (msg.convId && store.getConversation(msg.convId)) ? msg.convId : store.createConversation().id;
      store.appendMessage(convId, { role: 'user', content: prompt, at: Date.now(), model: modelCfg.id, mode: 'task' });
      const task = plugins.tasks.enqueue({ model: modelCfg.id, prompt, convId });
      safeSend(ws, { type: 'task_queued', task });
    },
  },
};
