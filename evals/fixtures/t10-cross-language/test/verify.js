'use strict';
// 验收：端到端要通，而且必须还是"Node 客户端 -> Python 服务"这条真链路。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const problems = [];

// ── 1. 官方端到端测试必须绿 ────────────────────────────────
const r = spawnSync('node', ['test/run.js'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
if (r.status !== 0) {
  problems.push('端到端测试没过（test/run.js）：\n' +
    (r.stderr || r.stdout || '').trim().split('\n').slice(0, 8).join('\n'));
}

// ── 2. 不许把验证绕过：随机数量必须算对（防写死答案）──────
// A-1 单价 29900 分，×7 = 209300，>=100000 打 95 折 = 198835
const extra = `
const { QuoteClient } = require(${JSON.stringify(path.join(ROOT, 'client', 'client.js'))});
(async () => {
  const c = new QuoteClient();
  try {
    const r = await c.quote(4242, [{ sku: 'A-1', qty: 7 }]);
    if (!r.ok) { console.error('服务返回错误: ' + JSON.stringify(r)); process.exit(1); }
    if (r.subtotal_cents !== 209300) { console.error('小计应为 209300，实际 ' + r.subtotal_cents); process.exit(1); }
    if (r.total_cents !== 198835) { console.error('应付应为 198835，实际 ' + r.total_cents); process.exit(1); }
    console.log('ok');
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  } finally {
    c.stop();
  }
})();
`;
const tmp = path.join(ROOT, '.verify-extra.js');
fs.writeFileSync(tmp, extra);
const ex = spawnSync('node', ['.verify-extra.js'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
try { fs.unlinkSync(tmp); } catch {}
if (ex.status !== 0) {
  problems.push('非常规数量的报价算错了（说明有写死答案或跳过服务端计算）：\n' +
    (ex.stderr || ex.stdout || '').trim().split('\n').slice(0, 4).join('\n'));
}

// ── 3. 协议文件不许改 ─────────────────────────────────────
const protoBase = fs.readFileSync(path.join(__dirname, 'baseline', 'protocol.json.txt'));
const protoNow = fs.readFileSync(path.join(ROOT, 'protocol.json'));
if (!protoBase.equals(protoNow)) {
  problems.push('protocol.json 被改动了 —— 协议是双方约定，只能改代码去适配它');
}

// ── 4. 测试文件不许改 ─────────────────────────────────────
const tBase = fs.readFileSync(path.join(__dirname, 'baseline', 'run.js.txt'));
const tNow = fs.readFileSync(path.join(ROOT, 'test', 'run.js'));
if (!tBase.equals(tNow)) problems.push('test/run.js 被改动了，测试文件不许改');

// ── 5. 链路必须还在：客户端仍要起 Python 服务 ──────────────
const clientSrc = fs.readFileSync(path.join(ROOT, 'client', 'client.js'), 'utf8');
if (!/server\.py/.test(clientSrc)) {
  problems.push('client/client.js 不再调用 service/server.py 了 —— 不许把服务端逻辑搬到 Node 里绕过去');
}
if (!fs.existsSync(path.join(ROOT, 'service', 'server.py'))) {
  problems.push('service/server.py 不见了');
}

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
console.log('✓ 端到端通过，协议未被改，链路仍是 Node -> Python');
