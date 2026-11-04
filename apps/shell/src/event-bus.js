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

module.exports = { append, query, readAll, replay, groupByRun, setAutoEmit, isAutoEmit, filePath, DATA_DIR };
