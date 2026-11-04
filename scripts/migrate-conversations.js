#!/usr/bin/env node
// ============================================================
// Nova — 会话数据迁移 / 事件流回填
//
// 全保旧数据：只补字段、不改语义；原 conversations.json 先备份再写。
// 从历史消息按原始时间回填 events.jsonl，让旧会话也能被时间线回放、
// 被 insights 统计，不需要等到新 run 才有数据。
//
// 用法：
//   node scripts/migrate-conversations.js            # 执行
//   node scripts/migrate-conversations.js --dry-run # 只报告
//   node scripts/migrate-conversations.js --force   # events.jsonl 已存在也重建
// ============================================================
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.NOVA_DATA_DIR || path.join(ROOT, 'data');
const CONV_FILE = path.join(DATA_DIR, 'conversations.json');
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');
const DRY = process.argv.includes('--dry-run');
const FORCE = process.argv.includes('--force');

function uid(n) { return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n); }

function main() {
  if (!fs.existsSync(CONV_FILE)) { console.error('未找到 ' + CONV_FILE); process.exit(1); }
  let convs;
  try { convs = JSON.parse(fs.readFileSync(CONV_FILE, 'utf8')); }
  catch (e) { console.error('conversations.json 解析失败，拒绝迁移:', e.message); process.exit(1); }
  if (!Array.isArray(convs)) { console.error('conversations.json 不是数组，拒绝迁移'); process.exit(1); }

  if (fs.existsSync(EVENTS_FILE) && fs.statSync(EVENTS_FILE).size > 0 && !FORCE) {
    console.log('events.jsonl 已存在且非空，跳过回填（要重建请加 --force）');
    return;
  }

  const events = [];
  let msgCount = 0, toolCount = 0, patched = 0;

  for (const c of convs) {
    if (!c.id) { c.id = uid(12); patched++; }
    if (!c.createdAt) { c.createdAt = Date.now(); patched++; }
    if (!c.updatedAt) { c.updatedAt = c.createdAt; patched++; }
    if (!c.status) { c.status = 'idle'; patched++; }
    c.messages = Array.isArray(c.messages) ? c.messages : [];
    if (!c.model) { c.model = (c.messages[0] && c.messages[0].model) || 'chat'; patched++; }

    events.push({
      id: uid(16), at: c.createdAt, convId: c.id, runId: null, actor: 'system',
      type: 'conversation.create', data: { title: c.title || '会话', model: c.model },
    });

    for (const m of c.messages) {
      if (!m.id) { m.id = uid(8); patched++; }
      if (!m.at) { m.at = c.createdAt; patched++; }
      msgCount++;
      if (m.role === 'tool') {
        toolCount++;
        events.push({
          id: uid(16), at: m.at, convId: c.id, runId: null, actor: 'system',
          type: 'tool_call', data: { tcId: m.tcId || m.id, tool: m.tool || 'tool', status: m.status || 'done', durationMs: m.durationMs || null },
        });
        events.push({
          id: uid(16), at: m.at + 1, convId: c.id, runId: null, actor: 'system',
          type: 'tool_result', data: { tcId: m.tcId || m.id, tool: m.tool || 'tool', status: m.status || 'done' },
        });
      } else {
        events.push({
          id: uid(16), at: m.at, convId: c.id, runId: null, actor: 'system',
          type: 'message', data: { id: m.id, role: m.role, model: m.model || null, mode: m.mode || null, at: m.at, chars: String(m.content || '').length },
        });
      }
    }
    events.push({
      id: uid(16), at: c.updatedAt || c.createdAt, convId: c.id, runId: null, actor: 'system',
      type: 'status', data: { status: c.status },
    });
  }

  events.sort((a, b) => a.at - b.at);
  console.log(`会话 ${convs.length} 个 / 消息 ${msgCount} 条 / 工具调用 ${toolCount} 次 / 补字段 ${patched} 处 / 回填事件 ${events.length} 条`);
  if (DRY) { console.log('--dry-run：未写盘'); return; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = CONV_FILE + '.bak-' + stamp;
  fs.copyFileSync(CONV_FILE, backup);
  const tmp = CONV_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(convs, null, 2), 'utf8');
  fs.renameSync(tmp, CONV_FILE);

  const old = fs.existsSync(EVENTS_FILE) ? fs.readFileSync(EVENTS_FILE, 'utf8') : '';
  if (FORCE && old.trim()) {
    fs.copyFileSync(EVENTS_FILE, EVENTS_FILE + '.bak-' + stamp);
  }
  fs.writeFileSync(EVENTS_FILE, events.map(e => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''), 'utf8');
  console.log('已备份会话 -> ' + backup);
  console.log('已写入事件流 -> ' + EVENTS_FILE);
}

main();
