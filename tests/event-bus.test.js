// 事件流：append-only 入账、按会话/类型查询、时间线回放、损坏行容错
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-eventbus-'));
process.env.NOVA_DATA_DIR = tmp;
const bus = require('../apps/shell/src/event-bus');

test('追加写入后可按会话、类型、时间查询', () => {
  bus.append({ convId: 'c1', runId: 'r1', type: 'run.start', data: { model: 'm1' } });
  bus.append({ convId: 'c1', runId: 'r1', type: 'usage', data: { inTokens: 12, outTokens: 8, cost: 0.01 } });
  bus.append({ convId: 'c2', type: 'message', data: { role: 'user' } });
  const c1 = bus.query({ convId: 'c1' });
  assert.equal(c1.length, 2);
  assert.equal(bus.query({ convId: 'c1', types: ['usage'] }).length, 1);
  assert.equal(bus.replay('c2').length, 1);
  assert.equal(bus.query({ limit: 1 }).length, 1);
});

test('事件字段完整且顺序即时间顺序', () => {
  const all = bus.readAll();
  assert.equal(all.length, 3);
  for (const e of all) {
    assert.ok(e.id && e.at && e.type && e.actor === 'system');
    assert.ok(typeof e.data === 'object');
  }
  assert.ok(all[0].at <= all[1].at);
});

test('按 run 分组可回放一次完整执行', () => {
  const runs = bus.groupByRun('c1');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].runId, 'r1');
  assert.deepEqual(runs[0].events.map(e => e.type), ['run.start', 'usage']);
});

test('JSONL 中损坏行被跳过，不影响其余事件', () => {
  fs.appendFileSync(bus.filePath(), 'NOT-JSON\n', 'utf8');
  assert.equal(bus.readAll().length, 3);
});

test('统一会话层把真实 usage 聚合，无 usage 时不推算', () => {
  const store = {
    getConversation: () => ({ id: 'c1', model: 'm1', status: 'done', messages: [] }),
    createConversation: () => { throw new Error('not used'); },
    setConversationMeta: () => true,
  };
  const v2 = require('../apps/shell/store-v2')({
    store,
    config: { dataDir: tmp },
    models: { listPublic: () => [{ id: 'm1', contextWindow: 1000 }] },
  });
  const ins = v2.getInsights('c1');
  assert.equal(ins.hasRealUsage, true);
  assert.equal(ins.usage.inTokens, 12);
  assert.equal(ins.usage.outTokens, 8);
  assert.equal(ins.totalTokens, 20);
  assert.equal(ins.contextWindow, 1000);
  assert.equal(ins.contextPct, 2);
  assert.equal(v2.getInsights('c2').hasRealUsage, false);
});

test('旧版网关用量日志（无 usageSource）被标成推算值，不冒充真实 usage', () => {
  fs.writeFileSync(path.join(tmp, 'gateway-usage.jsonl'),
    '{"ts":1,"model":"m1","inTokens":4,"outTokens":1,"cost":0}\n' +
    '{"ts":2,"model":"m1","inTokens":9,"outTokens":7,"cost":0,"usageSource":"provider","estimated":false}\n', 'utf8');
  const v2 = require('../apps/shell/store-v2')({
    store: { getConversation: () => ({ id: 'c1', model: 'm1', messages: [] }), setConversationMeta: () => true },
    config: { dataDir: tmp },
    models: { listPublic: () => [{ id: 'm1', contextWindow: 1000 }] },
  });
  const gw = v2.getInsights('c1').gateway;
  assert.equal(gw.calls, 2);
  assert.equal(gw.estimated, 1);
  const rows = v2.readGatewayUsage();
  assert.equal(rows[0].usageSource, 'legacy-approx');
  assert.equal(rows[1].usageSource, 'provider');
});

// 管道被禁的环境（沙箱/受限令牌）里这条要 spawn 子进程读 stdout，跑不了就显式跳过
const { pipeBlockedReason } = require('./_spawn-guard');

test('未设置 NOVA_DATA_DIR 时，事件流与 config.dataDir 同目录（不落到 apps/data）',
  { skip: pipeBlockedReason() }, () => {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env };
  delete env.NOVA_DATA_DIR;
  const script = "const c=require('./apps/shell/src/config');const b=require('./apps/shell/src/event-bus');console.log(JSON.stringify({cfg:c.dataDir,bus:b.DATA_DIR,file:b.filePath()}))";
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), env, encoding: 'utf8',
  }));
  assert.equal(out.bus, out.cfg, '事件流数据目录与全局配置不一致');
  assert.equal(path.dirname(out.file), out.cfg);
  assert.ok(!out.bus.endsWith(path.join('apps', 'data')));
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
