// ============================================================
// Nova 插件 — 定时任务（cron）
// 标准 5 字段 cron 计划，每 30s 扫描，到点把任务塞进后台任务队列。
// 依赖 tasks 插件（到期入队执行）。
// 接管：HTTP /api/schedule*
// ============================================================
const createCronService = require('./cron-service');

module.exports = {
  name: 'cron',
  version: '1.0.0',
  desc: '定时任务：cron 计划自动执行后台任务',
  depends: ['tasks'],

  init(ctx) {
    const { store, utils } = ctx;
    return createCronService({ store, tasks: ctx.plugins.tasks });
  },

  routes: [
    {
      method: 'GET', path: '/api/schedule',
      async handler(req, res, { json, plugins }) { json(res, 200, plugins.cron.list()); },
    },
    {
      method: 'POST', path: '/api/schedule',
      async handler(req, res, { body, json, plugins }) {
        try { json(res, 200, plugins.cron.create(body)); }
        catch (e) { json(res, 400, { error: e.message }); }
      },
    },
    {
      method: 'PUT', prefix: '/api/schedule/',
      async handler(req, res, kit) {
        const { urlPath, body, json, plugins } = kit;
        const id = urlPath.split('/')[3];
        const s = plugins.cron.update(id, body);
        if (!s) { json(res, 404, { error: 'not found' }); return; }
        json(res, 200, s);
      },
    },
    {
      method: 'DELETE', prefix: '/api/schedule/',
      async handler(req, res, kit) {
        const { urlPath, json, plugins } = kit;
        plugins.cron.remove(urlPath.split('/')[3]);
        json(res, 200, { ok: true });
      },
    },
  ],
};
