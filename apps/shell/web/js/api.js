/* ===== HTTP API 封装 =====
 * 所有请求统一带上启动时注入的令牌；后端 http-routes 对 /api/* 做校验。
 * 对外网关 /v1/* 使用独立的 GATEWAY_TOKEN，不走这里。
 */
// 令牌来源：① 服务端注入（只有本机访问才注入，见 src/index.js）
//           ② 手机配对后存在 localStorage 的设备令牌（/m.html 写入）
function currentToken() {
  if (window.NOVA_TOKEN) return window.NOVA_TOKEN;
  try { return localStorage.getItem('nova.token') || ''; } catch { return ''; }
}

function authHeaders(extra) {
  const h = Object.assign({}, extra || {});
  const t = currentToken();
  if (t) h['x-nova-token'] = t;
  return h;
}

/* 令牌失效兜底。
 * 场景：服务端换了主令牌 / 设备被吊销后，浏览器 localStorage 里还留着旧令牌。
 * 结果就是能进页面，但每个 /api/* 都 401，各视图把异常吞掉 → 只剩空壳白屏，
 * 页面自己没有任何自救手段（用户只能手动清缓存）。这里统一收口：
 * 清掉旧令牌，回登录页重新验一次。
 * 只在开了登录（NOVA_LOGIN_ON=1）时才跳，否则未开登录的部署会被锁死。 */
let kicked = false;
function onAuthFail() {
  if (kicked) return;
  kicked = true;
  window.NOVA_TOKEN = '';
  try { localStorage.removeItem('nova.token'); } catch (e) {}
  if (window.NOVA_LOGIN_ON === '1' && location.pathname !== '/login.html') {
    location.replace('/login.html');
  }
}

function httpError(r, url) {
  if (r.status === 401) onAuthFail();
  return new Error('HTTP ' + r.status + ' ' + url);
}

export async function getJSON(url) {
  const r = await fetch(url, { headers: authHeaders() });
  if (!r.ok) throw httpError(r, url);
  return r.json();
}

export async function sendJSON(url, method, body) {
  const opt = { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }) };
  if (body !== undefined) opt.body = JSON.stringify(body);
  if (method && method !== 'POST') opt.method = method;
  const r = await fetch(url, opt);
  if (!r.ok) {
    // 后端把真正的失败原因放在响应体的 error 里（「需要填 API Key」这种）。
    // 原来只抛 "HTTP 400"，调用方拿到的等于没信息，用户只看到「点了没反应」。
    let detail = '';
    try { const j = await r.clone().json(); if (j && j.error) detail = String(j.error); } catch (_) {}
    const err = httpError(r, url);
    if (detail) err.message = detail + (r.status === 401 ? '' : '');
    throw err;
  }
  return r.json();
}

async function del(url) {
  const r = await fetch(url, { method: 'DELETE', headers: authHeaders() });
  if (!r.ok) throw httpError(r, url);
  return r;
}

export const api = {
  conversations: () => getJSON('/api/conversations'),
  conversation: (id) => getJSON('/api/conversations/' + id),
  setConvModel: (id, model) => sendJSON('/api/conversations/' + id + '/model', 'PUT', { model }),
  delConversation: (id) => del('/api/conversations/' + id),
  delMessage: (id, mid) => del('/api/conversations/' + id + '/messages/' + mid),
  upload: (name, dataB64, mime) => sendJSON('/api/upload', 'POST', { name, data: dataB64, mime }),
  newConversation: (body) => sendJSON('/api/conversations', 'POST', body),
  models: () => getJSON('/api/models'),
  modelsConfig: () => getJSON('/api/models/config'),
  putModels: (models) => sendJSON('/api/models/config', 'PUT', { models }),
  gatewayUsage: () => getJSON('/api/gateway/usage'),
  gatewayConfig: () => getJSON('/api/gateway/config'),
  executors: () => getJSON('/api/executors'),
  saveGatewayConfig: (models) => sendJSON('/api/gateway/config', 'PUT', { models }),
  testChannel: (model, channel, chan) => sendJSON('/api/gateway/test', 'POST', { model, channel, chan }),
  notifications: () => getJSON('/api/notifications'),
  readNotifications: () => sendJSON('/api/notifications/read', 'POST'),
  nodes: () => getJSON('/api/nodes'),
  skills: () => getJSON('/api/skills'),
  putSkills: (skills) => sendJSON('/api/skills', 'PUT', { skills }),
  hermesSkills: () => getJSON('/api/hermes-skills'),
  approvals: () => getJSON('/api/approvals'),
  putApprovals: (cfg) => sendJSON('/api/approvals', 'PUT', cfg),
  restartShell: () => sendJSON('/api/shell/restart', 'POST', {}),
  artifacts: (convId) => getJSON('/api/artifacts?convId=' + encodeURIComponent(convId || '')),
  artifactGet: (convId, id) => getJSON('/api/artifacts/get?convId=' + encodeURIComponent(convId || '') + '&id=' + encodeURIComponent(id)),
  artifactSave: (body) => sendJSON('/api/artifacts', 'POST', body),
  artifactDelete: (convId, id) => sendJSON('/api/artifacts/delete', 'POST', { convId, id }),
  pairNew: () => sendJSON('/api/pair/new', 'POST', {}),
  pairDevices: () => getJSON('/api/pair/devices'),
  pairRevoke: (id) => sendJSON('/api/pair/revoke', 'POST', { id }),
  mcp: () => getJSON('/api/mcp'),
  mcpScaffold: (data) => sendJSON('/api/mcp/scaffold', 'POST', data),
  files: (path) => getJSON('/api/files?path=' + encodeURIComponent(path || '')),
  fileRead: (path) => getJSON('/api/files/read?path=' + encodeURIComponent(path)),
  tasks: () => getJSON('/api/tasks'),
  longruns: () => getJSON('/api/longrun/list'),
  stopLongrun: (convId, reason) => sendJSON('/api/longrun/stop', 'POST', { convId, reason }),
  newTask: (body) => sendJSON('/api/tasks', 'POST', body),
  cancelTask: (id) => sendJSON('/api/tasks/' + id + '/cancel', 'POST'),
  retryTask: (id) => sendJSON('/api/tasks/' + id + '/retry', 'POST'),
  delTask: (id) => del('/api/tasks/' + id),
  schedule: () => getJSON('/api/schedule'),
  newSchedule: (body) => sendJSON('/api/schedule', 'POST', body),
  putSchedule: (id, body) => sendJSON('/api/schedule/' + id, 'PUT', body),
  delSchedule: (id) => del('/api/schedule/' + id),
  projects: () => getJSON('/api/projects'),
  newProject: (body) => sendJSON('/api/projects', 'POST', body),
  setCurrentProject: (id) => sendJSON('/api/projects/current', 'POST', { id }),
  putProject: (id, body) => sendJSON('/api/projects/' + id, 'PUT', body),
  delProject: (id) => del('/api/projects/' + id),
  memory: () => getJSON('/api/memory'),
  addMemory: (text) => sendJSON('/api/memory', 'POST', { text }),
  delMemory: (id) => del('/api/memory/' + id),
  identity: () => getJSON('/api/identity'),
  saveIdentity: (body) => sendJSON('/api/identity', 'PUT', body),
  onboarding: () => getJSON('/api/onboarding'),
  onboardingTest: (body) => sendJSON('/api/onboarding/test', 'POST', body),
  onboardingComplete: (body) => sendJSON('/api/onboarding/complete', 'POST', body),
  onboardingSkip: () => sendJSON('/api/onboarding/skip', 'POST', {}),
  checkpoints: () => getJSON('/api/checkpoints'),
  previewCheckpoint: (body) => sendJSON('/api/checkpoints/preview', 'POST', body),
  restoreCheckpoint: (body) => sendJSON('/api/checkpoints/restore', 'POST', body),
  search: (q) => getJSON('/api/search?q=' + encodeURIComponent(q)),
  templates: () => getJSON('/api/templates'),
  newTemplate: (body) => sendJSON('/api/templates', 'POST', body),
  putTemplate: (id, body) => sendJSON('/api/templates/' + id, 'PUT', body),
  delTemplate: (id) => del('/api/templates/' + id),
  runTemplate: (id, values, convId) => sendJSON('/api/templates/run', 'POST', { id, values, convId }),
  insights: (convId) => getJSON('/api/insights' + (convId ? '?convId=' + encodeURIComponent(convId) : '')),
  usageSummary: () => getJSON('/api/usage/summary'),
  events: (convId, opts) => getJSON('/api/events?convId=' + encodeURIComponent(convId || '') +
    (opts && opts.limit ? '&limit=' + opts.limit : '') + (opts && opts.type ? '&type=' + encodeURIComponent(opts.type) : '')),
  commands: () => getJSON('/api/commands'),
  runCommand: (id, convId) => sendJSON('/api/commands/run', 'POST', { id, convId }),
  forkConversation: (id) => sendJSON('/api/conversations/' + id + '/fork', 'POST', {}),
  integrations: () => getJSON('/api/integrations'),
  saveIntegrations: (cfg) => sendJSON('/api/integrations', 'PUT', cfg),
  checkIntegrations: () => getJSON('/api/integrations/check'),
  mcpProbe: () => sendJSON('/api/mcp/probe', 'POST'),
  mcpCall: (data) => sendJSON('/api/mcp/call', 'POST', data),
  mcpEnable: (name, enabled) => sendJSON('/api/mcp/' + encodeURIComponent(name) + '/enabled', 'PUT', { enabled }),
  fileWrite: (path, content) => sendJSON('/api/files/write', 'PUT', { path, content }),
  changes: () => getJSON('/api/changes'),
  changeDiff: (path) => getJSON('/api/changes/diff?path=' + encodeURIComponent(path)),
  acceptChanges: (paths, message) => sendJSON('/api/changes/accept', 'POST', { paths, message }),
  discardChange: (path) => sendJSON('/api/changes/discard', 'POST', { path }),
  approvalGrants: () => getJSON('/api/approval-grants'),
  clearApprovalGrants: () => del('/api/approval-grants'),
  reloadPlugins: () => sendJSON('/api/plugins/reload', 'POST'),
  // 手机配对：桌面生成一次性码 / 查看已配对设备 / 吊销
  artifacts: (convId) => getJSON('/api/artifacts?convId=' + encodeURIComponent(convId || '')),
  artifactGet: (convId, id) => getJSON('/api/artifacts/get?convId=' + encodeURIComponent(convId || '') + '&id=' + encodeURIComponent(id)),
  artifactSave: (body) => sendJSON('/api/artifacts', 'POST', body),
  artifactDelete: (convId, id) => sendJSON('/api/artifacts/delete', 'POST', { convId, id }),
  pairNew: () => sendJSON('/api/pair/new', 'POST', {}),
  pairDevices: () => getJSON('/api/pair/devices'),
  pairRevoke: (id) => sendJSON('/api/pair/revoke', 'POST', { id }),
};
