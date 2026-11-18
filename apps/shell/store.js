// Nova 持久化层 — 会话/任务/通知 JSON 存储
// 写盘一律「临时文件 + 原子 rename」；JSON 损坏时先备份再降级，
// 绝不静默清空历史（旧实现读失败返回 []，下一次写就把全部会话抹平）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const eventBus = require('./src/event-bus');

// 所有持久化动作同步入账到事件流。迁移脚本用 NOVA_MIGRATING=1 关掉自动入账，
// 由脚本自己按原始时间回填，避免产生重复事件。
function emit(type, convId, data, at) {
  if (!eventBus.isAutoEmit()) return;
  try { eventBus.append({ type, convId, at: at || Date.now(), data: data || {} }); }
  catch (e) { console.error('[store] 事件入账失败:', e.message); }
}

// 数据统一放仓库根 data/（apps/shell/store.js → ../../data）
const DATA_DIR = process.env.NOVA_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const CONV_FILE = path.join(DATA_DIR, 'conversations.json');
const NOTIF_FILE = path.join(DATA_DIR, 'notifications.json');
const TASK_FILE = path.join(DATA_DIR, 'tasks.json');
const CRON_FILE = path.join(DATA_DIR, 'scheduled.json');
const PROJECT_FILE = path.join(DATA_DIR, 'projects.json');
const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');
const TEMPLATE_FILE = path.join(DATA_DIR, 'templates.json');

function ensure() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const seeds = [
    [CONV_FILE, []], [NOTIF_FILE, []], [TASK_FILE, []], [CRON_FILE, []],
    [PROJECT_FILE, { current: null, projects: [] }],
    [MEMORY_FILE, []], [TEMPLATE_FILE, []],
  ];
  for (const [file, seed] of seeds) {
    if (!fs.existsSync(file)) write(file, seed);
  }
}

function read(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return [];
    console.error('[store] 读取失败 ' + file + ': ' + e.message);
    return [];
  }
  try { return JSON.parse(raw); }
  catch (e) {
    const bak = file + '.corrupt-' + Date.now();
    try { fs.copyFileSync(file, bak); console.error('[store] JSON 损坏，已备份 -> ' + bak); }
    catch (e2) { console.error('[store] JSON 损坏且备份失败 ' + file + ': ' + e2.message); }
    return [];
  }
}

function write(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    // 不静默吞：留日志、留 .tmp 现场，供排查；不抛异常以免打断 HTTP 处理链。
    console.error('[store] 写入失败 ' + file + ': ' + e.message);
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function uid(len) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

ensure();

// 自愈清扫：上次进程退出时若有会话正跑在 'running'，done 回调已随进程消失，
// 状态会永远卡住 → 启动时统一标记为 failed（中断）
(function sweepStuckRuns() {
  try {
    const convs = read(CONV_FILE);
    let dirty = false;
    for (const c of convs) {
      if (c.status === 'running') { c.status = 'failed'; dirty = true; }
    }
    if (dirty) write(CONV_FILE, convs);
  } catch (e) { console.error('[store] 启动自愈跳过:', e.message); }
})();

// ============ 会话 ============
function listConversations() {
  return read(CONV_FILE).map(c => ({
    id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
    status: c.status || 'idle',
    // 来源渠道（weixin 等外部通道建的会话）。前端靠它区分"网页会话"和"渠道会话"：
    // 首屏选会话、以及收到别处发起的 run 事件时，不能把渠道会话当成当前对话。
    channel: c.channel || null,
    messageCount: (c.messages || []).length,
    model: c.model || (c.messages && c.messages[0] && c.messages[0].model) || 'chat',
    groupAgents: c.groupAgents || null,
    groupRounds: c.groupRounds || null,
    lastMsg: (c.messages && c.messages.length && c.messages[c.messages.length-1].content) || '',
  }));
}
function getConversation(id) {
  const c = read(CONV_FILE).find(c => c.id === id) || null;
  // 显式绑定的模型（聊天头下拉切换）优先；未绑定时从首条消息推导
  if (c && !c.model) c.model = (c.messages && c.messages[0] && c.messages[0].model) || 'chat';
  return c;
}
function createConversation(title, cfg) {
  const convs = read(CONV_FILE);
  const c = { id: uid(12), title: title || '新会话', createdAt: Date.now(), updatedAt: Date.now(), status: 'idle', messages: [] };
  if (cfg) {
    if (cfg.groupAgents && cfg.groupAgents.length) c.groupAgents = cfg.groupAgents;
    if (cfg.groupRounds) c.groupRounds = cfg.groupRounds;
    if (cfg.model) c.model = cfg.model;
  }
  convs.unshift(c);
  write(CONV_FILE, convs);
  emit('conversation.create', c.id, { title: c.title, model: c.model || null }, c.createdAt);
  return c;
}
function setConversationStatus(id, status) {
  const convs = read(CONV_FILE);
  const c = convs.find(x => x.id === id);
  if (!c) return;
  c.status = status;
  write(CONV_FILE, convs);
  emit('status', id, { status });
}
function deleteConversation(id) {
  write(CONV_FILE, read(CONV_FILE).filter(c => c.id !== id));
  emit('conversation.delete', id, {});
}
function setGroupMembers(id, groupAgents) {
  const convs = read(CONV_FILE);
  const c = convs.find(x => x.id === id);
  if (!c) return false;
  c.groupAgents = (groupAgents && groupAgents.length) ? groupAgents : null;
  if (!c.groupAgents) delete c.groupAgents;
  c.updatedAt = Date.now();
  write(CONV_FILE, convs);
  return true;
}
function appendMessage(convId, msg) {
  const convs = read(CONV_FILE);
  const c = convs.find(x => x.id === convId);
  if (!c) return;
  c.messages = c.messages || [];
  if (!msg.id) msg.id = uid(8);
  c.messages.push(msg);
  c.updatedAt = Date.now();
  emit('message', convId, { id: msg.id, role: msg.role, model: msg.model || null, mode: msg.mode || null, at: msg.at || Date.now(), chars: String(msg.content || '').length }, msg.at);
  // 标题：取第一条用户消息的前 20 字（content 可能是多模态数组，提取 text）
  if (c.title === '新会话' && msg.role === 'user') {
    let t = msg.content;
    if (Array.isArray(t)) {
      const txt = t.find(p => p && p.type === 'text' && p.text);
      t = txt ? txt.text : '[图片]';
    }
    c.title = String(t || '').replace(/\s+/g, ' ').slice(0, 20) || '新会话';
  }
  write(CONV_FILE, convs);
}
function deleteMessage(convId, msgId) {
  const convs = read(CONV_FILE);
  const c = convs.find(x => x.id === convId);
  if (!c || !Array.isArray(c.messages)) return false;
  let idx = -1;
  if (msgId !== undefined && msgId !== null) {
    idx = c.messages.findIndex(m => m.id === msgId || String(m.id) === String(msgId));
    if (idx < 0) idx = Number(msgId); // 兼容按 index 删除（历史消息无 id）
  }
  if (idx < 0 || idx >= c.messages.length) return false;
  c.messages.splice(idx, 1);
  c.updatedAt = Date.now();
  emit('message.delete', convId, { msgId });
  write(CONV_FILE, convs);
  return true;
}
function appendRunLog(convId, entry) {
  const convs = read(CONV_FILE);
  const c = convs.find(x => x.id === convId);
  if (!c) return;
  c.runLogs = c.runLogs || [];
  c.runLogs.push(entry);
  if (c.runLogs.length > 300) c.runLogs = c.runLogs.slice(-300);
  write(CONV_FILE, convs);
}
// 持久化工具调用为会话消息：按 tcId 幂等更新（running→done 只更新输出/状态，不重复插入）
function upsertToolCall(convId, tc) {
  const convs = read(CONV_FILE);
  const c = convs.find(x => x.id === convId);
  if (!c) return;
  c.messages = c.messages || [];
  const existing = tc.id ? c.messages.find(m => m.role === 'tool' && m.tcId && m.tcId === tc.id) : null;
  if (existing) {
    existing.tool = tc.tool;
    existing.args = tc.args;
    existing.output = tc.output || '';
    existing.status = tc.status;
    existing.at = Date.now();
  } else {
    c.messages.push({ id: uid(8), role: 'tool', tcId: tc.id, tool: tc.tool, args: tc.args, output: tc.output || '', status: tc.status, at: Date.now() });
  }
  c.updatedAt = Date.now();
  write(CONV_FILE, convs);
  emit(tc.status === 'running' || !tc.status ? 'tool_call' : 'tool_result', convId,
    { tcId: tc.id, tool: tc.tool, status: tc.status || null, durationMs: tc.durationMs || null, diff: tc.diff || null });
}

// 写会话自定义元数据(如 codex 会话 id/所属项目)。patch 会整块持久化到会话对象，供跨重启恢复。
function setConversationMeta(id, patch) {
  const convs = read(CONV_FILE);
  const c = convs.find(x => x.id === id);
  if (!c || !patch || typeof patch !== 'object') return false;
  Object.assign(c, patch);
  c.updatedAt = Date.now();
  write(CONV_FILE, convs);
  return true;
}

// ============ 通知 ============
function listNotifications() {
  return read(NOTIF_FILE);
}
function addNotification(type, title, body, convId) {
  const notifs = read(NOTIF_FILE);
  notifs.unshift({ id: uid(10), type, title, body, convId: convId || null, at: Date.now(), read: false });
  if (notifs.length > 100) notifs.length = 100;
  write(NOTIF_FILE, notifs);
  return notifs[0];
}
function markNotificationsRead() {
  const notifs = read(NOTIF_FILE);
  notifs.forEach(n => n.read = true);
  write(NOTIF_FILE, notifs);
}

// ============ 后台任务（持久队列）============
function listTasks() { return read(TASK_FILE); }
function getTask(id) { return read(TASK_FILE).find(t => t.id === id) || null; }
function createTask(fields) {
  const tasks = read(TASK_FILE);
  const task = { id: uid(12), status: 'queued', createdAt: Date.now(), ...fields };
  tasks.unshift(task);
  write(TASK_FILE, tasks);
  return task;
}
function updateTask(id, patch) {
  const tasks = read(TASK_FILE);
  const t = tasks.find(x => x.id === id);
  if (!t) return;
  Object.assign(t, patch);
  write(TASK_FILE, tasks);
}
function deleteTask(id) { write(TASK_FILE, read(TASK_FILE).filter(t => t.id !== id)); }

// ============ 定时任务（cron）============
function listSchedules() { return read(CRON_FILE); }
function getSchedule(id) { return read(CRON_FILE).find(s => s.id === id) || null; }
function createSchedule(fields) {
  const list = read(CRON_FILE);
  const rec = { id: uid(12), enabled: true, createdAt: Date.now(), ...fields };
  list.push(rec);
  write(CRON_FILE, list);
  return rec;
}
function updateSchedule(id, patch) {
  const list = read(CRON_FILE);
  const s = list.find(x => x.id === id);
  if (!s) return;
  Object.assign(s, patch);
  write(CRON_FILE, list);
}
function deleteSchedule(id) { write(CRON_FILE, read(CRON_FILE).filter(s => s.id !== id)); }

// ============ 项目（工作区）============
function readProjects() {
  const d = read(PROJECT_FILE);
  if (Array.isArray(d)) return { current: d[0] ? d[0].id : null, projects: d }; // 兼容旧格式
  return { current: d.current || null, projects: d.projects || [] };
}
function writeProjects(data) { write(PROJECT_FILE, data); }
function listProjects() {
  const { current, projects } = readProjects();
  return { current, projects };
}
function getProject(id) { return readProjects().projects.find(p => p.id === id) || null; }
function createProject(fields) {
  const d = readProjects();
  const p = { id: uid(12), name: fields.name || '未命名项目', desc: fields.desc || '', createdAt: Date.now(), ...fields, id: undefined };
  p.id = uid(12);
  d.projects.push(p);
  if (!d.current) d.current = p.id;
  writeProjects(d);
  return p;
}
function setCurrentProject(id) {
  const d = readProjects();
  if (!d.projects.some(p => p.id === id)) return false;
  d.current = id;
  writeProjects(d);
  return true;
}
function updateProject(id, patch) {
  const d = readProjects();
  const p = d.projects.find(x => x.id === id);
  if (!p) return null;
  Object.assign(p, patch);
  writeProjects(d);
  return p;
}
function deleteProject(id) {
  const d = readProjects();
  const next = d.projects.filter(p => p.id !== id);
  if (next.length === d.projects.length) return false;
  d.projects = next;
  if (d.current === id) d.current = next.length ? next[0].id : null;
  writeProjects(d);
  return true;
}

// ============ 记忆（跨会话持久信息）============
function listMemory() { return read(MEMORY_FILE); }
function addMemory(text) {
  const list = read(MEMORY_FILE);
  const rec = { id: uid(10), text: String(text || '').trim(), at: Date.now() };
  list.unshift(rec);
  if (list.length > 200) list.length = 200;
  write(MEMORY_FILE, list);
  return rec;
}
function deleteMemory(id) { write(MEMORY_FILE, read(MEMORY_FILE).filter(m => m.id !== id)); }

// ============ 任务模板 / 配方库 ============
function listTemplates() { return read(TEMPLATE_FILE); }
function getTemplate(id) { return read(TEMPLATE_FILE).find(t => t.id === id) || null; }
function createTemplate(fields) {
  const list = read(TEMPLATE_FILE);
  const rec = {
    id: uid(10),
    name: String(fields.name || '').trim() || '未命名模板',
    prompt: String(fields.prompt || '').trim(),
    model: fields.model || 'huoshan',
    params: Array.isArray(fields.params) ? fields.params : [], // [{name,label,placeholder,default}]
    desc: String(fields.desc || '').trim(),
    at: Date.now(),
  };
  list.unshift(rec);
  write(TEMPLATE_FILE, list);
  return rec;
}
function updateTemplate(id, fields) {
  const list = read(TEMPLATE_FILE);
  const i = list.findIndex(t => t.id === id);
  if (i < 0) return null;
  const cur = list[i];
  if (fields.name !== undefined) cur.name = String(fields.name).trim() || cur.name;
  if (fields.prompt !== undefined) cur.prompt = String(fields.prompt).trim();
  if (fields.model !== undefined) cur.model = fields.model;
  if (fields.params !== undefined && Array.isArray(fields.params)) cur.params = fields.params;
  if (fields.desc !== undefined) cur.desc = String(fields.desc).trim();
  write(TEMPLATE_FILE, list);
  return cur;
}
function deleteTemplate(id) { write(TEMPLATE_FILE, read(TEMPLATE_FILE).filter(t => t.id !== id)); }

// 渲染模板：把 {{变量}} 替换为用户传入值
function renderTemplate(id, values) {
  const t = getTemplate(id);
  if (!t) return null;
  const vals = values || {};
  let prompt = t.prompt;
  for (const p of t.params) {
    const v = vals[p.name] !== undefined && vals[p.name] !== null ? String(vals[p.name]) : (p.default || '');
    prompt = prompt.split('{{' + p.name + '}}').join(v);
  }
  // 清理未替换的占位符
  prompt = prompt.replace(/\{\{[^}]+\}\}/g, m => '');
  return { template: t, prompt };
}

// ============ 会话全局检索（跨会话模糊搜索消息内容）============
function searchConversations(q) {
  const kw = String(q || '').trim().toLowerCase();
  if (!kw) return [];
  const convs = read(CONV_FILE);
  const out = [];
  for (const c of convs) {
    const msgs = c.messages || [];
    for (const m of msgs) {
      const content = String(m.content || '');
      if (!content) continue;
      const idx = content.toLowerCase().indexOf(kw);
      if (idx >= 0) {
        // 截取命中片段上下文
        const start = Math.max(0, idx - 40);
        const end = Math.min(content.length, idx + kw.length + 60);
        const snippet = (start > 0 ? '…' : '') + content.slice(start, end) + (end < content.length ? '…' : '');
        out.push({
          convId: c.id,
          convTitle: c.title || '会话',
          role: m.role,
          model: m.model || null,
          at: m.at || c.updatedAt,
          snippet,
          msgIndex: msgs.indexOf(m),
        });
        if (out.length >= 200) return out;
      }
    }
  }
  return out;
}

module.exports = {
  emitEvent: (type, convId, data, at) => emit(type, convId, data, at),
  eventBus,
  listConversations, getConversation, createConversation, deleteConversation, setGroupMembers, appendMessage, deleteMessage, setConversationStatus, appendRunLog, upsertToolCall, setConversationMeta,
  listNotifications, addNotification, markNotificationsRead,
  listTasks, getTask, createTask, updateTask, deleteTask,
  listSchedules, getSchedule, createSchedule, updateSchedule, deleteSchedule,
  listProjects, getProject, createProject, setCurrentProject, updateProject, deleteProject,
  listMemory, addMemory, deleteMemory, searchConversations,
  listTemplates, getTemplate, createTemplate, updateTemplate, deleteTemplate, renderTemplate,
};