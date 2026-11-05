// ============================================================
// Nova — 编排内核（Orchestrator）「军官脑」
// 把「零件仓库」升级成「一个连贯办事的 agent」：
//   用户一个大目标 → LLM(大脑)拆成步骤 → 每步派现有 agent(army)
//     → 依次执行 → 汇总成一份完整交付。
// 这是 planner(只做一步路由) 之上的编排循环：
//   planner 决定"这一步交给谁"，orchestrator 决定"整体怎么拆怎么收"。
// 依赖注入：factory({ models, llm, agents, store, utils, safeSend }) → orchestrateService
// 流式汇报：step 开始/完成/失败 → 通过 onEvent 推给前端
// ============================================================
module.exports = function createOrchestrator({ models, llm, agents, store, utils, safeSend }) {
  const findModel = models.findModel;

  // LLM 把目标拆成步骤（流式读全，再解析 JSON）
  async function planSteps(brain, prompt, execIds) {
    const sys =
      '你是一个任务编排总指挥。请把用户的目标拆成 2~5 个有序的执行步骤，每个步骤都必须是"能交给单个 agent 独立完成"的具体任务。\n' +
      '可用执行 agent id：' + (execIds.join(', ') || 'codex') + '\n' +
      '请为每步指定最合适的执行 agent（从上面选）。\n' +
      '只输出一个 JSON 数组，不要任何多余文字，格式：\n' +
      '[{"doer":"agent-id","task":"这一步要做的事（描述给该 agent 的具体指令）"}]';
    let raw = '';
    let plan = null;
    try {
      await llm.streamOpenAIChat(brain, [{ role: 'system', content: sys }, { role: 'user', content: prompt }], d => { raw += d; });
      const cleaned = raw.replace(/```json|```/g, '').trim();
      const start = cleaned.indexOf('['), end = cleaned.lastIndexOf(']');
      if (start >= 0 && end > start) {
        plan = JSON.parse(cleaned.slice(start, end + 1));
      }
    } catch (e) {
      return { ok: false, steps: [], error: '规划失败: ' + e.message };
    }
    if (!Array.isArray(plan) || !plan.length) return { ok: false, steps: [], error: '大脑未返回有效步骤' };
    return { ok: true, steps: plan.slice(0, 6) };
  }

  // 主循环：拆解 → 依次执行 → 汇总
  async function runOrchestrate(ws, prompt, convId, brainId, execIds) {
    const brain = findModel(brainId) || findModel('huoshan') || findModel('deepseek') || null;
    if (!brain) {
      safeSend(ws, { type: 'orchestrate', phase: 'error', text: '没有可用大脑模型(需可对话模型)去拆解任务', convId });
      return;
    }
    // 执行 agent 池：只保留 canAgent 的；过滤掉纯对话模型
    const execs = (execIds || []).map(id => findModel(id)).filter(m => m && m.canAgent);
    const execIdsVal = execs.map(m => m.id);
    if (!execs.length) { safeSend(ws, { type: 'orchestrate', phase: 'error', text: '没有可执行 agent，请先添加', convId }); return; }

    store.setConversationStatus(convId, 'running');
    safeSend(ws, { type: 'orchestrate', phase: 'start', text: '🧠 编排开始，正在拆解任务…', convId });

    // 1) 拆解
    const plan = await planSteps(brain, prompt, execIdsVal);
    if (!plan.ok) {
      safeSend(ws, { type: 'orchestrate', phase: 'error', text: '✗ ' + plan.error, convId });
      store.setConversationStatus(convId, 'failed');
      return;
    }
    safeSend(ws, { type: 'orchestrate', phase: 'plan', text: '📋 已拆解为 ' + plan.steps.length + ' 步', steps: plan.steps, convId });

    // 2) 依次执行（用现有 agents.runOneRequest，复用落库/流式）
    const results = [];
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      const mc = execs.find(m => m.id === step.doer) || execs[0]; // 该步指定 agent 不存在则用第一个
      store.appendMessage(convId, { role: 'assistant', content: '【第' + (i + 1) + '步】交给 ' + (mc.name || mc.id) + '：' + step.task, at: Date.now(), model: mc.id, mode: 'plan' });
      safeSend(ws, { type: 'orchestrate', phase: 'step_start', index: i, doer: mc.id, task: step.task, convId });
      const r = await agents.runOneRequest(ws, mc, step.task, convId, 'orchestrate');
      results.push({ index: i, doer: step.doer, task: step.task, code: r.code, out: (r.full || '').slice(0, 2000) });
      safeSend(ws, { type: 'orchestrate', phase: 'step_done', index: i, doer: step.doer, code: r.code, convId });
    }

    // 3) 汇总（可跳过：若只有一步，结果已在上一步完整输出）
    let summary = null;
    if (plan.steps.length > 1) {
      safeSend(ws, { type: 'orchestrate', phase: 'summarize', text: '📝 全部完成，正在汇总…', convId });
      const sys2 = '你是任务编排总指挥。以下是完成一个目标时，各步骤的执行结果。请给用户一份简洁的最终交付总结：做了什么、关键结果、有无未完成风险。不要罗列原始对话。';
      let sm = '';
      const body = plan.steps.map((s, i) => `【步骤${i + 1}/${s.doer}】${s.task}\n结果片段：${(results[i] ? results[i].out : '') || '(空)'}`).join('\n\n');
      try {
        await llm.streamOpenAIChat(brain, [{ role: 'system', content: sys2 }, { role: 'user', content: body }], d => { sm += d; });
        summary = sm;
        store.appendMessage(convId, { role: 'assistant', content: '📝 **最终交付**\n\n' + summary, at: Date.now(), model: brain.id, mode: 'summary' });
        safeSend(ws, { type: 'orchestrate', phase: 'delta', text: summary, convId });
      } catch (e) { summary = '(汇总失败)'; }
    }

    store.setConversationStatus(convId, 'done');
    const notif = store.addNotification('task', '编排完成', `共 ${plan.steps.length} 步 ✓`, convId);
    safeSend(ws, { type: 'orchestrate', phase: 'done', steps: plan.steps.length, convId });
    safeSend(ws, { type: 'notify', notif });
    return { code: 0, steps: plan.steps.length };
  }

  return { runOrchestrate };
};