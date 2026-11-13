// ============================================================
// Nova — 后台任务服务（阶段1：后台任务中心）
// 解决"长任务只能在 WS 连接里等，App 切后台/断网就丢"的痛点。
// 核心：持久任务队列（tasks.json）+ 后台常驻执行器（独立于任何 WS 连接）。
// 任务入队即返回，后台串行执行，结果落盘 + 广播实时进度 + 发通知。
// 依赖注入：factory({ config, store, models, agents, llm, broadcast })
//   broadcast(obj) —— 向所有在线客户端广播一条消息（由 ws-handler 提供）
// ============================================================

module.exports = function createTaskService({ config, store, models, agents, llm, broadcast }) {
  const queue = [];        // 排队中的任务 id（入队顺序）
  let workerStarted = false;
  let running = false;     // 当前是否正在执行（串行，一次一个）

  // ===== 公共 API =====
  function listTasks() {
    return store.listTasks().map(t => ({
      id: t.id, model: t.model, prompt: t.prompt, status: t.status,
      convId: t.convId || null, rc: t.rc ?? null, elapsed: t.elapsed || null,
      createdAt: t.createdAt, startedAt: t.startedAt || null, finishedAt: t.finishedAt || null,
      resultPreview: t.result ? String(t.result).slice(0, 120) : '',
    }));
  }
  function getTask(id) { return store.getTask(id); }

  function enqueue(fields) {
    const task = store.createTask(fields);
    queue.push(task.id);
    ensureWorker();
    return store.getTask(task.id);
  }

  function cancel(id) {
    const t = store.getTask(id);
    if (!t) return false;
    if (t.status === 'queued') {
      const i = queue.indexOf(id);
      if (i >= 0) queue.splice(i, 1);
      store.updateTask(id, { status: 'cancelled', finishedAt: Date.now() });
      return true;
    }
    if (t.status === 'running') {
      // 标记取消；正在执行的进程由超时/自然结束兜底，结果不落成功
      store.updateTask(id, { cancelled: true });
      return true;
    }
    return false;
  }

  function remove(id) { return store.deleteTask(id); }

  function retry(id) {
    const t = store.getTask(id);
    if (!t) return null;
    return enqueue({ model: t.model, prompt: t.prompt, convId: t.convId || null });
  }

  // ===== 后台执行器 =====
  function ensureWorker() {
    if (workerStarted) return;
    workerStarted = true;
    setInterval(runLoop, 400);
  }

  async function runLoop() {
    if (running) return;
    if (!queue.length) return;
    const id = queue.shift();
    const task = store.getTask(id);
    if (!task || task.status !== 'queued') { runLoop(); return; }
    running = true;
    try { await execute(task); }
    catch (e) { store.updateTask(id, { status: 'failed', rc: -1, error: String((e && e.message) || e), finishedAt: Date.now() }); }
    running = false;
    runLoop();
  }

  function execute(task) {
    return new Promise(resolve => {
      store.updateTask(task.id, { status: 'running', startedAt: Date.now() });
      const started = Date.now();
      // 单执行器阶段：忽略任务记录里残留的 codex / hermes / 纯对话模型，
      // 一律交给内核。否则旧任务会绕到 canChat 分支退化成一段没有工具的回答。
      const mc = models.findModel('nova-kernel');
      const elap = () => ((Date.now() - started) / 1000).toFixed(1);
      const adapter = { safeSend: obj => broadcast({ ...obj, taskId: task.id, convId: task.convId || null }) };
      let full = '';

      const finish = (code) => {
        const cur = store.getTask(task.id) || {};
        const cancelled = !!cur.cancelled;
        const status = cancelled ? 'cancelled' : (code === 0 ? 'done' : 'failed');
        const rc = cancelled ? -1 : code;
        store.updateTask(task.id, { status, rc, elapsed: elap(), finishedAt: Date.now(), result: String(full || '').slice(0, 20000) });
        const notif = store.addNotification('task',
          (code === 0 ? '后台任务完成' : '后台任务失败') + (cancelled ? '（已取消）' : ''),
          String(task.prompt || '').slice(0, 30) + (code === 0 ? ' ✓' : ' ✗'), task.convId || null);
        broadcast({ type: 'notify', notif });
        broadcast({ type: 'task_done', taskId: task.id, rc, elapsed: elap() });
        resolve();
      };

      if (!mc) { finish(-1); return; }

      if (mc.canAgent) {
        // 复用 agent 执行（codex/hermes），模式标记为 task
        agents.runOneRequest(adapter, mc, task.prompt, task.convId, 'task').then(r => {
          full = r.full || '';
          finish(r.code);
        });
      } else if (mc.canChat) {
        // 纯对话模型任务：走流式对话
        if (task.convId) {
          store.appendMessage(task.convId, { role: 'user', content: task.prompt, at: Date.now(), model: mc.id });
          store.setConversationStatus(task.convId, 'running');
        }
        llm.streamOpenAIChat(mc, [{ role: 'user', content: task.prompt }], d => { full += d; adapter.safeSend({ type: 'delta', text: d }); })
          .then(() => {
            if (task.convId) {
              store.appendMessage(task.convId, { role: 'assistant', content: full, at: Date.now(), model: mc.id });
              store.setConversationStatus(task.convId, 'done');
            }
            finish(0);
          })
          .catch(() => {
            if (task.convId) store.setConversationStatus(task.convId, 'failed');
            finish(-1);
          });
      } else {
        finish(-1);
      }
    });
  }

  return { listTasks, getTask, enqueue, cancel, remove, retry };
};