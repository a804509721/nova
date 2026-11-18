#!/usr/bin/env node
/* 一轮到底慢在哪：把 events.jsonl 里的工具耗时和"模型回合间隔"拆开
 *
 * 用法：node tools/run-breakdown.js [convId] [次数]
 *   不给 convId 就取最近有工具事件的会话；不给次数默认最近 6 轮。
 *
 * 指标定义（都来自 data/events.jsonl，不是估算）：
 *   工具耗时   = tool_result.data.durationMs 之和（真正在跑命令/改文件的时间）
 *   模型回合   = 上一条 tool_result 到下一条 tool_call 的间隔（模型在想+在生成）
 *   回合中位数 = 每次"等模型"要多久，乘上工具调用次数就是一轮的下限
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const eventsFile = path.join(process.env.NOVA_DATA_DIR || path.join(ROOT, 'data'), 'events.jsonl');

function load() {
  let raw;
  try { raw = fs.readFileSync(eventsFile, 'utf8'); } catch { console.error('读不到 ' + eventsFile); process.exit(1); }
  return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function main() {
  const evs = load();
  const convArg = process.argv[2];
  const limit = Number(process.argv[3]) || 6;

  let convId = convArg;
  if (!convId) {
    for (let i = evs.length - 1; i >= 0; i--) {
      if (evs[i].type === 'tool_call' && evs[i].convId) { convId = evs[i].convId; break; }
    }
  }
  if (!convId) { console.log('没有找到任何工具事件'); return; }

  const runs = {};
  for (const e of evs) {
    if (e.convId !== convId) continue;
    const rid = e.data && e.data.runId;
    if (!rid) continue;
    const r = (runs[rid] = runs[rid] || { calls: [], results: [] });
    if (e.type === 'tool_call') r.calls.push(e);
    if (e.type === 'tool_result') r.results.push(e);
  }

  const ids = Object.keys(runs).filter((k) => runs[k].calls.length)
    .sort((a, b) => runs[a].calls[0].at - runs[b].calls[0].at).slice(-limit);
  if (!ids.length) { console.log('会话 ' + convId + ' 没有可用数据'); return; }

  const toolDur = {}; const toolCnt = {}; const allGaps = [];
  console.log('会话 ' + convId + '\n');
  for (const id of ids) {
    const r = runs[id];
    const t0 = r.calls[0].at;
    const t1 = (r.results[r.results.length - 1] || r.calls[r.calls.length - 1]).at;
    const toolMs = r.results.reduce((a, e) => a + (e.data.durationMs || 0), 0);
    const gaps = [];
    for (let i = 1; i < r.calls.length; i++) {
      const prev = r.results.filter((e) => e.at <= r.calls[i].at).pop();
      if (prev) gaps.push(r.calls[i].at - prev.at);
    }
    allGaps.push(...gaps);
    for (const x of r.results) {
      const n = (x.data && x.data.tool) || '?';
      toolDur[n] = (toolDur[n] || 0) + (x.data.durationMs || 0);
      toolCnt[n] = (toolCnt[n] || 0) + 1;
    }
    const med = gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)] || 0;
    console.log(`${new Date(t0).toISOString().slice(11, 19)} run=${id.slice(0, 8)} `
      + `工具${String(r.calls.length).padStart(2)}次 全程${((t1 - t0) / 1000).toFixed(0)}s | `
      + `工具耗时${(toolMs / 1000).toFixed(0)}s | 模型回合${(gaps.reduce((a, b) => a + b, 0) / 1000).toFixed(0)}s 中位${(med / 1000).toFixed(1)}s`);
  }

  allGaps.sort((a, b) => a - b);
  if (allGaps.length) {
    console.log(`\n模型回合间隔 ${allGaps.length} 个样本：最小 ${(allGaps[0] / 1000).toFixed(1)}s  `
      + `中位 ${(allGaps[Math.floor(allGaps.length / 2)] / 1000).toFixed(1)}s  `
      + `p90 ${(allGaps[Math.floor(allGaps.length * 0.9)] / 1000).toFixed(1)}s`);
  }
  console.log('\n工具耗时排行（总/次数/均值）:');
  Object.entries(toolDur).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .forEach(([n, ms]) => console.log(`  ${n.padEnd(12)} ${(ms / 1000).toFixed(1)}s  ${toolCnt[n]}次  均${(ms / toolCnt[n] / 1000).toFixed(2)}s`));
}

main();
