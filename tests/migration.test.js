// 迁移：旧会话零丢失、事件流可回放、dry-run 不写盘、备份存在
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { pipeBlockedReason } = require('./_spawn-guard');

// 三条用例都要 spawn 迁移脚本并读输出：管道被禁的环境里显式跳过，而不是假红
const SKIP = pipeBlockedReason();

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'migrate-conversations.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-migrate-'));
const convFile = path.join(tmp, 'conversations.json');
const evFile = path.join(tmp, 'events.jsonl');

const original = [
  { id: 'old1', title: '中文标题', createdAt: 1000, updatedAt: 3000, status: 'done', messages: [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '在', model: 'm1' },
    { role: 'tool', tcId: 't1', tool: 'write_file', output: 'ok' },
  ] },
  { id: 'old2', title: '新会话', createdAt: 2000, updatedAt: 2500, messages: [] },
];
fs.writeFileSync(convFile, JSON.stringify(original), 'utf8');

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, NOVA_DATA_DIR: tmp },
    encoding: 'utf8',
  });
}

test('dry-run 只报告不写盘', { skip: SKIP }, () => {
  const r = run(['--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--dry-run：未写盘/);
  assert.equal(fs.existsSync(evFile), false);
});

test('正式迁移后会话数、消息数与内容零丢失', { skip: SKIP }, () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  const convs = JSON.parse(fs.readFileSync(convFile, 'utf8'));
  assert.equal(convs.length, 2);
  assert.equal(convs[0].messages.length, 3);
  assert.equal(convs[0].title, '中文标题');
  assert.equal(convs[0].messages[0].content, '你好');
  // 只补字段，不改语义
  for (const m of convs[0].messages) assert.ok(m.id && m.at, '消息补齐 id/at');
});

test('事件流按时间回填，包含会话、消息、工具与状态', { skip: SKIP }, () => {
  const lines = fs.readFileSync(evFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(lines.length >= 7);
  const types = new Set(lines.map(e => e.type));
  for (const t of ['conversation.create', 'message', 'tool_call', 'tool_result', 'status']) {
    assert.ok(types.has(t), '缺少事件类型 ' + t);
  }
  const ats = lines.map(e => e.at);
  assert.deepEqual(ats, [...ats].sort((a, b) => a - b), '事件按时间排序');
});

test('原文件有备份，重复执行不会覆盖已有事件流', { skip: SKIP }, () => {
  assert.ok(fs.readdirSync(tmp).some(f => f.startsWith('conversations.json.bak-')));
  const before = fs.readFileSync(evFile, 'utf8');
  const r = run([]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /跳过回填/);
  assert.equal(fs.readFileSync(evFile, 'utf8'), before);
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
