/* 决策轨迹（#11）：这一轮做了什么、按什么顺序、哪步失败了、花了多少
 *
 * 现状只有 events.jsonl（全量、看不出结构）。轨迹是按轮整理过的视图：
 *   { convId, runId, model, prompt, plan[], tools[], usage, verdict }
 * 落盘 data/traces/<convId>/<runId>.json，单文件上限 200KB。
 *
 * 验收：单文件 <200KB；工具链顺序与结果可读；事件页/接口能按轮打开。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const T = require('../apps/shell/src/trace-store');

function mkTrace() {
  return T.createTrace({ convId: 'conv-1', runId: 'run-1', model: 'nova-kernel', prompt: '修个 bug' });
}

test('工具链按顺序记录，running→done 合并成一条', () => {
  const tr = mkTrace();
  T.recordTool(tr, { id: 'a', tool: 'read_file', args: { path: '/x' }, status: 'running' });
  T.recordTool(tr, { id: 'b', tool: 'terminal', args: { command: 'npm test' }, status: 'running' });
  T.recordTool(tr, { id: 'a', tool: 'read_file', status: 'done', durationMs: 12, result: '文件内容…' });

  assert.equal(tr.tools.length, 2, '同一 id 的完成事件不能新增一条');
  assert.equal(tr.tools[0].status, 'done');
  assert.equal(tr.tools[0].durationMs, 12);
  assert.equal(tr.tools[1].status, 'running');
  assert.deepEqual(tr.tools.map(t => t.tool), ['read_file', 'terminal'], '顺序不能变');
});

test('计划与验证结论进轨迹', () => {
  const tr = mkTrace();
  tr.plan = [{ title: '#3 工具并发', status: 'completed' }];
  T.finishTrace(tr, { usage: { inTokens: 1000, cachedTokens: 900 }, verdict: { ok: true, code: 0 } });
  assert.equal(tr.plan.length, 1);
  assert.equal(tr.usage.cachedTokens, 900);
  assert.equal(tr.verdict.ok, true);
  assert.ok(tr.endedAt, '要有结束时间');
});

test('落盘后可读回，且权限 600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-trace-'));
  try {
    const tr = mkTrace();
    T.recordTool(tr, { id: 'a', tool: 'terminal', status: 'done', durationMs: 5, result: 'ok' });
    T.finishTrace(tr, { usage: { inTokens: 1 } });
    const file = T.writeTrace(dir, tr);
    assert.ok(file && fs.existsSync(file));
    if (process.platform !== 'win32') {
      const mode = fs.statSync(file).mode & 0o777;
      assert.equal(mode, 0o600, '轨迹里可能有代码片段，权限要 600');
    }
    const back = T.readTrace(dir, 'conv-1', 'run-1');
    assert.equal(back.runId, 'run-1');
    assert.equal(back.tools[0].tool, 'terminal');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('超 200KB 会被压缩，且标记 truncated', () => {
  const tr = mkTrace();
  const big = 'x'.repeat(4000);
  // 直接构造超限数据：recordTool 会把字段截到 240 字，所以这里手动塞
  for (let i = 0; i < 120; i++) {
    tr.tools.push({ id: `t${i}`, tool: 'read_file', args: big, status: 'done', durationMs: 1, result: big });
  }
  const before = Buffer.byteLength(JSON.stringify(tr));
  assert.ok(before > 200 * 1024, '构造的数据本来就该超限');
  const shrunk = T.shrink(tr);
  const after = Buffer.byteLength(JSON.stringify(shrunk));
  assert.ok(after <= 200 * 1024, `压缩后 ${after} 字节应 ≤200KB`);
  assert.equal(shrunk.truncated, true);
  assert.ok(shrunk.tools.length >= 10, '不能把工具链砍没');
});

test('列出轨迹：按开始时间倒序', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-trace2-'));
  try {
    for (const [rid, ts] of [['r1', 1000], ['r2', 2000]]) {
      const tr = T.createTrace({ convId: 'c', runId: rid, startedAt: ts });
      T.writeTrace(dir, tr);
    }
    const list = T.listTraces(dir, 'c');
    assert.deepEqual(list.map(x => x.runId), ['r2', 'r1']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('没有 runId 不落盘（不写垃圾文件）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-trace3-'));
  try {
    assert.equal(T.writeTrace(dir, { convId: 'c' }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
