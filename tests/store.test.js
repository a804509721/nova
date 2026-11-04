/* 持久化层回归测试：node --test tests/store.test.js
 * 用临时目录隔离，绝不碰真实 data/。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-store-'));
process.env.NOVA_DATA_DIR = tmp;
const store = require('../apps/shell/store.js');

test('会话增删与消息追加可持久化', () => {
  const c = store.createConversation('回归测试', { model: 'test' });
  assert.ok(c.id);
  store.appendMessage(c.id, { role: 'user', content: '第一条' });
  store.appendMessage(c.id, { role: 'assistant', content: '回复' });
  const got = store.getConversation(c.id);
  assert.equal(got.messages.length, 2);
  assert.equal(got.title, '回归测试');
  store.deleteConversation(c.id);
  assert.equal(store.getConversation(c.id), null);
});

test('写盘是合法 JSON，且不残留 .tmp 文件', () => {
  store.addMemory('记一条');
  const raw = fs.readFileSync(path.join(tmp, 'memory.json'), 'utf8');
  assert.deepEqual(JSON.parse(raw)[0].text, '记一条');
  const leftovers = fs.readdirSync(tmp).filter(f => f.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('JSON 损坏时备份原文件，不静默清空历史', () => {
  const file = path.join(tmp, 'tasks.json');
  fs.writeFileSync(file, '{ 这不是 JSON');
  const before = fs.readdirSync(tmp).filter(f => f.includes('.corrupt-')).length;
  delete require.cache[require.resolve('../apps/shell/store.js')];
  const reloaded = require('../apps/shell/store.js');
  assert.deepEqual(reloaded.listTasks(), []);
  const after = fs.readdirSync(tmp).filter(f => f.includes('.corrupt-'));
  assert.equal(after.length, before + 1, '应生成 .corrupt- 备份');
  assert.match(fs.readFileSync(path.join(tmp, after[0]), 'utf8'), /这不是 JSON/);
  // 恢复干净文件，避免影响后续用例
  fs.writeFileSync(file, '[]');
});

test('工具调用按 tcId 幂等更新，不重复插入', () => {
  const c = store.createConversation('工具测试');
  store.upsertToolCall(c.id, { id: 't1', tool: 'read_file', args: {}, output: '', status: 'running' });
  store.upsertToolCall(c.id, { id: 't1', tool: 'read_file', args: {}, output: 'OK', status: 'done' });
  const msgs = store.getConversation(c.id).messages.filter(m => m.role === 'tool');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].status, 'done');
  assert.equal(msgs[0].output, 'OK');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});
