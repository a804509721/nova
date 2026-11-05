// ============================================================
// Nova — 定时任务服务（阶段2）
// 让用户安排后台任务按 cron 计划自动执行。
// 依赖注入：factory({ store, tasks }) → cronService
//   tasks —— 后台任务服务（用于到期时入队执行）
// 调度：每 30s 扫描一次启用的定时任务，到点就把任务塞进后台队列。
// cron 支持标准 5 字段（分 时 日 月 周，0=周日，* 任意）
// ============================================================

const MIN = { 0: 0, 1: 0, 2: 1, 3: 1, 4: 0 };
const MAX = { 0: 59, 1: 23, 2: 31, 3: 12, 4: 6 };

function parseField(str, min, max) {
  const set = new Set();
  if (str === '*' || str === '') { for (let i = min; i <= max; i++) set.add(i); return set; }
  str.split(',').forEach(p => {
    if (p.includes('-')) {
      const [a, b] = p.split('-').map(Number);
      for (let i = a; i <= b; i++) set.add(i);
    } else if (p.startsWith('*/')) {
      const step = parseInt(p.slice(2), 10) || 1;
      for (let i = min; i <= max; i += step) set.add(i);
    } else if (!isNaN(+p)) { set.add(+p); }
  });
  return set;
}

function parseCron(expr) {
  if (!expr) return null;
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((p, i) => parseField(p, MIN[i], MAX[i]));
  return fields;
}

function match(fields, d) {
  return fields[0].has(d.getMinutes())
    && fields[1].has(d.getHours())
    && fields[2].has(d.getDate())
    && fields[3].has(d.getMonth() + 1)
    && fields[4].has(d.getDay());
}

function nextMatch(fields, from) {
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  for (let i = 0; i < 60 * 24 * 366; i++) { // 最多搜一年
    d.setMinutes(d.getMinutes() + 1);
    if (match(fields, d)) return new Date(d);
  }
  return null;
}

module.exports = function createCronService({ store, tasks }) {
  function list() {
    return store.listSchedules().map(s => ({
      id: s.id, name: s.name, model: s.model, prompt: s.prompt, convId: s.convId || null,
      cron: s.cron, enabled: !!s.enabled, createdAt: s.createdAt,
      lastRun: s.lastRun || null, nextRun: s.nextRun || null,
    }));
  }

  function create(fields) {
    const cron = String(fields.cron || '').trim();
    const parsed = parseCron(cron);
    if (!parsed) throw new Error('cron 表达式无效（需 5 字段：分 时 日 月 周）');
    const next = nextMatch(parsed, new Date());
    return store.createSchedule({
      name: String(fields.name || '定时任务').slice(0, 40),
      model: fields.model, prompt: String(fields.prompt || '').trim(),
      convId: fields.convId || null, cron,
      nextRun: next ? next.getTime() : null,
    });
  }

  function update(id, patch, keepNext) {
    const cur = store.getSchedule(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    // 若 cron 变了，重新计算下次执行时间
    if (patch.cron && patch.cron !== cur.cron) {
      const parsed = parseCron(patch.cron);
      const n = parsed ? nextMatch(parsed, new Date()) : null;
      next.nextRun = n ? n.getTime() : null;
    }
    store.updateSchedule(id, next);
    return store.getSchedule(id);
  }

  function remove(id) { store.deleteSchedule(id); return true; }

  // ===== 调度循环：每 30s 扫描，到期即入队后台任务 =====
  setInterval(() => {
    const now = Date.now();
    store.listSchedules().forEach(s => {
      if (!s.enabled || !s.nextRun) return;
      if (now < s.nextRun) return;
      const parsed = parseCron(s.cron);
      if (!parsed) return;
      // 触发后台任务（入队即执行，断网/重启不丢）
      try { tasks.enqueue({ model: s.model, prompt: s.prompt, convId: s.convId || null }); } catch (e) { console.log('[cron] 入队失败', s.id, e.message); }
      const n = nextMatch(parsed, new Date(now));
      store.updateSchedule(s.id, { lastRun: now, nextRun: n ? n.getTime() : null });
    });
  }, 30000);

  return { list, create, update, remove };
};