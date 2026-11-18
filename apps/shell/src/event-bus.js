// ============================================================
// Nova — append-only 事件流
//
// 一次 run 里的所有事实（消息、工具调用、状态、审批、真实用量）统一入账到
// data/events.jsonl。同一份数据驱动 UI 时间线、用量统计与审计导出，
// 不需要在界面里从 DOM 反推，也不按字符数推算 token。
//
// 设计约束：
//   - 只追加，不改写、不删除；每行一条完整 JSON（JSONL）
//   - 同步 appendFileSync：store 层是同步 API，Node 单线程下无并发撕裂
//   - 迁移脚本设 NOVA_MIGRATING=1 可关闭自动入账，避免回填产生重复事件
// ============================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 数据目录只认 config.dataDir（与 store.js / 迁移脚本 / 各服务同一个事实源）。
// 早先按 __dirname 上两级算，会落到 apps/data，导致历史事件流读不到。
const config = require('./config');
const DATA_DIR = config.dataDir;
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');

let autoEmit = process.env.NOVA_MIGRATING !== '1';

function setAutoEmit(on) { autoEmit = !!on; }
function isAutoEmit() { return autoEmit; }
function filePath() { return EVENTS_FILE; }

function append(ev) {
  if (!ev || !ev.type) return null;
  const rec = {
    id: crypto.randomBytes(8).toString('hex'),
    at: Number(ev.at) || Date.now(),
    convId: ev.convId || null,
    runId: ev.runId || null,
    actor: ev.actor || 'system', // 认证这轮不碰：所有事件归属 system
    type: String(ev.type),
    data: ev.data || {},
  };
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(EVENTS_FILE, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    console.error('[event-bus] 追加失败:', e.message);
    return null;
  }
  return rec;
}

// 读取全部事件（顺序即时间顺序）。损坏行跳过但不中断。
function readAll() {
  let raw;
  try { raw = fs.readFileSync(EVENTS_FILE, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 跳过损坏行 */ }
  }
  return out;
}

function query(opts) {
  const o = opts || {};
  const types = o.types && o.types.length ? new Set(o.types) : null;
  const out = [];
  for (const ev of readAll()) {
    if (o.convId && ev.convId !== o.convId) continue;
    if (o.runId && ev.runId !== o.runId) continue;
    if (o.since && ev.at < o.since) continue;
    if (o.until && ev.at > o.until) continue;
    if (types && !types.has(ev.type)) continue;
    out.push(ev);
  }
  if (o.limit && out.length > o.limit) return out.slice(-o.limit);
  return out;
}

function replay(convId) { return query({ convId }); }

// 按 run 分组，供时间线回放
function groupByRun(convId) {
  const runs = new Map();
  for (const ev of query({ convId })) {
    const key = ev.runId || 'legacy';
    if (!runs.has(key)) runs.set(key, { runId: key, startedAt: ev.at, events: [] });
    const r = runs.get(key);
    r.events.push(ev);
    r.endedAt = ev.at;
  }
  return [...runs.values()];
}

// 用量聚合：usage 事件 → 按天（近 14 天）+ 按模型 + 总计。
// estimated:true 的是字符推算的旧数据，单列不计入真实用量。
function getUsageSummary() {
  const DAY = 86400000;
  const days = new Map();   // yyyy-mm-dd → {in,out,calls,estimatedCalls}
  const models = new Map(); // model → {in,out,calls,estimatedCalls,latencyMs}
  let tIn = 0, tOut = 0, tCached = 0, tCost = 0, tCalls = 0, tEst = 0, tLat = 0;
  const since = Date.now() - 14 * DAY;
  for (const ev of query({ types: ['usage'], since })) {
    const d = ev.data || {};
    const est = !!d.estimated;
    const inTok = Number(d.inTokens) || 0;
    const cachedTok = Number(d.cachedTokens) || 0;   // 前缀缓存命中（约 1/10 计价）
    const cost = Number(d.cost) || 0;
    const outTok = Number(d.outTokens) || 0;
    const lat = Number(d.latencyMs) || 0;
    const key = new Date(ev.at).toISOString().slice(0, 10);
    const day = days.get(key) || { in: 0, out: 0, cached: 0, calls: 0, estimatedCalls: 0 };
    if (est) day.estimatedCalls++; else day.calls++;
    day.in += inTok; day.out += outTok; day.cached += cachedTok;
    days.set(key, day);
    const mk = d.model || 'unknown';
    const m = models.get(mk) || { in: 0, out: 0, cached: 0, calls: 0, estimatedCalls: 0, latencyMs: 0 };
    if (est) m.estimatedCalls++; else m.calls++;
    m.in += inTok; m.out += outTok; m.cached += cachedTok; m.latencyMs += lat;
    models.set(mk, m);
    tIn += inTok; tOut += outTok; tCached += cachedTok; tCost += cost; tLat += lat;
    if (est) tEst++; else tCalls++;
  }
  const dayList = [];
  for (let i = 13; i >= 0; i--) {
    const key = new Date(Date.now() - i * DAY).toISOString().slice(0, 10);
    const d = days.get(key) || { in: 0, out: 0, cached: 0, calls: 0, estimatedCalls: 0 };
    dayList.push({ date: key, ...d, total: d.in + d.out });
  }
  const modelList = [...models.entries()]
    .map(([model, m]) => ({ model, ...m, avgLatencyMs: m.calls ? Math.round(m.latencyMs / m.calls) : 0 }))
    .sort((a, b) => (b.in + b.out) - (a.in + a.out));
  return {
    since,
    totals: { in: tIn, out: tOut, cached: tCached, cost: +tCost.toFixed(4), total: tIn + tOut, calls: tCalls, estimatedCalls: tEst, avgLatencyMs: tCalls ? Math.round(tLat / tCalls) : 0 },
    byDay: dayList,
    byModel: modelList,
  };
}

module.exports = { append, query, readAll, replay, groupByRun, getUsageSummary, setAutoEmit, isAutoEmit, filePath, DATA_DIR };
