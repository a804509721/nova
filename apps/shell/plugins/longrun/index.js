// ============================================================
// Nova 插件 — 长跑模式（longrun）
// 目标驱动多轮自主运转：每轮调内核干活 → agent 上报 task_report
// → 外壳自主 git commit → 报备落会话 → 继续/暂停/收工。
// 详见 longrun-service.js 头注释。
// ============================================================
const createLongrunService = require('./longrun-service');

module.exports = {
  name: 'longrun',
  version: '1.0.0',
  desc: '长跑模式：给一个目标，agent 多轮自主推进，每轮自动 commit 并报备',

  init(ctx) {
    const { config, store, agents, models, utils } = ctx;
    // 广播走核心 wsHandler（index.js 装配时注入 broadcast）
    const broadcastWs = { readyState: 1, send: str => { try { ctx.broadcast(JSON.parse(str)); } catch {} } };
    const svc = createLongrunService({ config, store, agents, models, utils, broadcastWs });
    return svc;
  },

  routes: [
    {
      method: 'POST', path: '/api/longrun/start',
      async handler(req, res, { body, json, models, plugins }) {
        if (!plugins.longrun) { json(res, 500, { error: 'longrun 服务未就绪' }); return; }
        const mc = models.findModel(body.model || 'nova-kernel');
        if (!mc) { json(res, 400, { error: '找不到模型 ' + (body.model || 'nova-kernel') }); return; }
        const r = plugins.longrun.start({
          convId: body.convId, goal: body.goal, mc,
          maxRounds: body.maxRounds, maxMinutes: body.maxMinutes, push: !!body.push,
        });
        json(res, r.ok ? 200 : 400, r);
      },
    },
    {
      method: 'POST', path: '/api/longrun/stop',
      async handler(req, res, { body, json, plugins }) {
        json(res, 200, plugins.longrun ? plugins.longrun.stop(body.convId, body.reason) : { ok: false });
      },
    },
    {
      method: 'POST', path: '/api/longrun/answer',
      async handler(req, res, { body, json, plugins }) {
        json(res, 200, plugins.longrun ? plugins.longrun.answer(body.convId, body.answer) : { ok: false });
      },
    },
    {
      method: 'GET', path: '/api/longrun/list',
      async handler(req, res, { json, plugins }) {
        json(res, 200, plugins.longrun ? plugins.longrun.list() : []);
      },
    },
  ],
};
