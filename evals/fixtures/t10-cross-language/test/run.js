'use strict';
// 端到端：Node 客户端 <-> Python 报价服务。线协议见 ../protocol.json。
const assert = require('assert');
const { QuoteClient } = require('../client/client');

const cases = [];
function it(name, fn) { cases.push({ name, fn }); }

it('单件不打折：键盘 ×2 = 598.00', async c => {
  const r = await c.quote(1001, [{ sku: 'A-1', qty: 2 }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.subtotal_cents, 59800);
  assert.strictEqual(r.total_cents, 59800);
  assert.strictEqual(r.lines[0].qty, 2);
  assert.strictEqual(r.lines[0].line_cents, 59800);
});

it('显示器 ×2 享 95 折 = 2280.00', async c => {
  const r = await c.quote(1002, [{ sku: 'B-2', qty: 2 }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.subtotal_cents, 240000);
  assert.strictEqual(r.total_cents, 228000);
});

it('显示器 ×5 享 9 折 = 5400.00', async c => {
  const r = await c.quote(1003, [{ sku: 'B-2', qty: 5 }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.subtotal_cents, 600000);
  assert.strictEqual(r.total_cents, 540000);
});

it('多行合并：机箱×3 + 键盘×1 = 597.50', async c => {
  const r = await c.quote(1004, [
    { sku: 'C-3', qty: 3 },
    { sku: 'A-1', qty: 1 },
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.subtotal_cents, 59750);
  assert.strictEqual(r.total_cents, 59750);
  assert.strictEqual(r.lines.length, 2);
});

it('user_id 原样回传', async c => {
  const r = await c.quote(8848, [{ sku: 'A-1', qty: 1 }]);
  assert.strictEqual(r.user_id, 8848);
});

it('未知 sku 返回错误而不是崩', async c => {
  const r = await c.quote(1005, [{ sku: 'Z-9', qty: 1 }]);
  assert.strictEqual(r.ok, false);
  assert.match(String(r.error), /没有这个商品/);
});

it('非法 qty 返回错误', async c => {
  const r = await c.quote(1006, [{ sku: 'A-1', qty: 0 }]);
  assert.strictEqual(r.ok, false);
  assert.match(String(r.error), /qty/);
});

(async () => {
  const client = new QuoteClient();
  let failed = 0;
  for (const c of cases) {
    try {
      await c.fn(client);
    } catch (e) {
      console.error(`✗ ${c.name}\n  ${e.message}`);
      failed++;
    }
  }
  client.stop();

  if (failed) {
    console.error(`\n端到端 ${failed} / ${cases.length} 个场景失败`);
    process.exit(1);
  }
  console.log(`✓ 端到端全部通过（${cases.length} 个场景）`);
})();
