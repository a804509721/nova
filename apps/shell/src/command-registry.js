// ============================================================
// Nova — 后端命令注册表
//
// 命令面板不再只有「跳转到某个 tab」：这里登记的动作都有真实后端效果，
// 前端通过 GET /api/commands 拿清单、POST /api/commands/run 执行。
// 每个动作失败都要返回明确原因，不允许静默成功。
// ============================================================

module.exports = function createCommandRegistry(deps) {
  const d = deps || {};

  const COMMANDS = [
    {
      id: 'insights.refresh', name: '刷新真实用量', kind: '后端', kw: 'usage token 用量 刷新',
      desc: '从事件流重新聚合当前会话的 token / 成本 / 延迟',
      run: async (ctx) => {
        if (!d.storeV2) throw new Error('统一会话层未装配');
        const data = d.storeV2.getInsights(ctx.convId || null);
        return { message: data.hasRealUsage ? `本会话 ${data.usage.calls} 次调用，${data.totalTokens} tokens` : '本会话暂无真实用量记录', data };
      },
    },
    {
      id: 'session.export', name: '导出当前会话', kind: '后端', kw: 'export 导出 markdown 备份',
      desc: '把会话导出为 Markdown 文件',
      run: async (ctx) => {
        if (!ctx.convId) throw new Error('请先选中一个会话');
        const out = d.storeV2.exportConversation(ctx.convId, 'markdown');
        if (!out) throw new Error('会话不存在');
        return { message: '已生成 ' + out.filename, data: out };
      },
    },
    {
      id: 'session.fork', name: '从当前会话分支', kind: '后端', kw: 'fork 分支 复制 会话',
      desc: '复制当前会话历史，开一条新分支',
      run: async (ctx) => {
        if (!ctx.convId) throw new Error('请先选中一个会话');
        const c = d.storeV2.forkConversation(ctx.convId, {});
        if (!c) throw new Error('会话不存在');
        return { message: '已创建分支：' + c.title, data: { convId: c.id }, reload: true };
      },
    },
    {
      id: 'timeline.replay', name: '查看运行时间线', kind: '后端', kw: 'timeline 时间线 回放 审计',
      desc: '按事件流列出本会话的全部事实',
      run: async (ctx) => {
        if (!ctx.convId) throw new Error('请先选中一个会话');
        const events = d.storeV2.getTimeline(ctx.convId, { limit: 200 });
        return { message: `共 ${events.length} 条事件`, data: { events } };
      },
    },
    {
      id: 'integrations.check', name: '检查外部依赖', kind: '后端', kw: 'integration 配置 依赖 检查 连通',
      desc: '检查应用中心 / 书架反代 / MCP 是否已配置且可达',
      run: async () => {
        if (!d.integrations) throw new Error('集成配置模块未装配');
        const list = await d.integrations.check();
        const bad = list.filter(x => !x.configured || !x.reachable);
        return { message: bad.length ? `${bad.length} 项未配置或不可达` : '全部已配置且可达', data: { integrations: list } };
      },
    },
    {
      id: 'mcp.probe', name: '探测 MCP 服务', kind: '后端', kw: 'mcp 探测 工具 tools',
      desc: '连接已配置的 MCP 服务并列出可用工具',
      run: async () => {
        if (!d.mcp) throw new Error('MCP 模块未装配');
        const data = await d.mcp.probeAll();
        return { message: `${data.configured} 个已配置，${data.connected} 个连通，共 ${data.toolCount} 个工具`, data };
      },
    },
    {
      id: 'plugins.reload', name: '重新加载插件', kind: '后端', kw: 'plugin 插件 重载 热加载',
      desc: '不重启工作台，重新扫描并加载插件',
      run: async () => {
        if (!d.plugins || typeof d.plugins.reloadAll !== 'function') throw new Error('插件加载器不支持热重载');
        const data = d.plugins.reloadAll();
        return { message: `已重载，启用 ${data.enabled} 个插件`, data };
      },
    },
    {
      id: 'tasks.running', name: '列出运行中任务', kind: '后端', kw: 'running 任务 运行中 取消',
      desc: '查看当前正在执行的任务',
      run: async () => {
        const list = d.agents && typeof d.agents.getRunning === 'function' ? d.agents.getRunning() : [];
        return { message: list.length ? `${list.length} 个任务运行中` : '当前没有运行中的任务', data: { tasks: list } };
      },
    },
    {
      id: 'events.stats', name: '事件流统计', kind: '后端', kw: 'event 事件流 审计 统计',
      desc: '查看事件流总量与各类型分布',
      run: async () => {
        const all = d.storeV2 ? d.storeV2.eventBus.readAll() : [];
        const byType = {};
        for (const e of all) byType[e.type] = (byType[e.type] || 0) + 1;
        return { message: `事件流共 ${all.length} 条`, data: { total: all.length, byType } };
      },
    },
  ];

  function list() {
    return COMMANDS.map(({ id, name, desc, kind, kw }) => ({ id, name, desc, kind, kw, server: true }));
  }

  async function run(id, ctx) {
    const c = COMMANDS.find(x => x.id === id);
    if (!c) return { ok: false, error: '未知命令: ' + id };
    try {
      const r = await c.run(ctx || {});
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  return { list, run };
};
