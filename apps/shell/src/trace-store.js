// 决策轨迹（#11）：把"这一轮到底做了什么、为什么"落成可回放的文件
//
// 现状只有事件流（events.jsonl，全量、看不懂）。轨迹是**按轮整理过的视图**：
//   { convId, runId, model, startedAt, plan, tools[], usage, verdict }
// 每轮一个文件：data/traces/<convId>/<runId>.json，单文件上限 200KB。
//
// 纯函数 + 一个落盘函数，便于单测；不依赖 shell / ws。
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 200 * 1024;
const MAX_TOOLS = 120;          // 一轮最多记 120 条工具
const BRIEF = 240;              // 每条字段截断长度

function brief(v, n = BRIEF) {
  const s = typeof v === 'string' ? v : JSON.stringify(v == null ? '' : v);
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function createTrace({ convId, runId, model, prompt, startedAt }) {
  return {
    convId: convId || null,
    runId: runId || null,
    model: model || null,
    prompt: brief(prompt, 200),
    startedAt: startedAt || Date.now(),
    endedAt: null,
    plan: [],
    tools: [],
    usage: null,
    verdict: null,
    truncated: false,
  };
}

// 记录一次工具调用（调用时 status=running，返回时补 status/duration/结果摘要）
function recordTool(trace, entry) {
  if (!trace || !entry) return trace;
  if (trace.tools.length >= MAX_TOOLS) { trace.truncated = true; return trace; }
  const e = trace.tools.find((t) => t.id && entry.id && t.id === entry.id && t.status === 'running');
  if (e) {
    e.status = entry.status || e.status;
    if (entry.durationMs != null) e.durationMs = entry.durationMs;
    if (entry.result != null) e.result = brief(entry.result);
    if (entry.isError) e.isError = true;
    return trace;
  }
  trace.tools.push({
    id: entry.id || null,
    tool: entry.tool || 'tool',
    args: brief(entry.args),
    status: entry.status || 'running',
    durationMs: entry.durationMs != null ? entry.durationMs : null,
    result: entry.result != null ? brief(entry.result) : null,
    isError: !!entry.isError,
    at: entry.at || Date.now(),
  });
  return trace;
}

function finishTrace(trace, { usage, verdict, endedAt } = {}) {
  if (!trace) return trace;
  trace.endedAt = endedAt || Date.now();
  trace.usage = usage || trace.usage || null;
  trace.verdict = verdict || trace.verdict || null;
  return trace;
}

// 单文件超 200KB 时：先砍每条的工具结果/参数，再砍最早的工具条目
function shrink(trace) {
  const size = (t) => Buffer.byteLength(JSON.stringify(t), 'utf8');
  if (size(trace) <= MAX_BYTES) return trace;
  trace.truncated = true;   // 只要动过就标记，别让人以为拿到的是全量
  for (const t of trace.tools) { t.args = brief(t.args, 80); t.result = brief(t.result, 80); }
  if (size(trace) <= MAX_BYTES) return trace;
  while (trace.tools.length > 10 && size(trace) > MAX_BYTES) {
    trace.tools.splice(0, 10);
    trace.truncated = true;
  }
  return trace;
}

function tracePath(dataDir, convId, runId) {
  const safe = (s) => String(s || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  const name = safe(runId) || 'run';
  return path.join(dataDir, 'traces', safe(convId) || 'unknown', name.endsWith('.json') ? name : name + '.json');
}

function writeTrace(dataDir, trace) {
  if (!trace || !trace.runId) return null;
  const t = shrink(trace);
  const file = tracePath(dataDir, trace.convId, trace.runId);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(t, null, 1));
    try { fs.chmodSync(file, 0o600); } catch {}
    return file;
  } catch { return null; }
}

function readTrace(dataDir, convId, runId) {
  try { return JSON.parse(fs.readFileSync(tracePath(dataDir, convId, runId), 'utf8')); } catch { return null; }
}

function listTraces(dataDir, convId) {
  // 注意：不能拿 tracePath 反推目录 —— convId 为空时它会落到 traces/unknown/，
  // 而真实轨迹是按会话分目录存的，于是 /api/traces 永远返回空数组（实测踩到的就是这）。
  const root = path.join(dataDir, 'traces');
  let dirs;
  if (convId) {
    dirs = [path.dirname(tracePath(dataDir, convId, 'x'))];
  } else {
    try {
      dirs = fs.readdirSync(root)
        .map((d) => path.join(root, d))
        .filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
    } catch { return []; }
  }
  const rows = [];
  for (const dir of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      let head = {};
      try { head = JSON.parse(fs.readFileSync(full, 'utf8')); } catch {}
      let size = 0;
      try { size = fs.statSync(full).size; } catch {}
      rows.push({
        convId: head.convId || path.basename(dir),
        runId: head.runId || f.replace(/\.json$/, ''),
        startedAt: head.startedAt || null,
        endedAt: head.endedAt || null,
        tools: (head.tools || []).length,
        model: head.model || null,
        prompt: head.prompt || '',
        usage: head.usage || null,
        verdict: head.verdict || null,
        size,
      });
    }
  }
  return rows.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

module.exports = {
  MAX_BYTES, createTrace, recordTool, finishTrace, shrink,
  tracePath, writeTrace, readTrace, listTraces,
};
