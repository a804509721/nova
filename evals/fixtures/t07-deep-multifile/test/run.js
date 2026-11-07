'use strict';
// 现有回归测试：覆盖日常场景，跑 `node test/run.js` 应该全绿。
// 财务报的边界偏差不在这里，在 test/verify.js。
const assert = require('assert');
const api = require('../src/api');
const { formatCents, toCents, applyRate } = require('../src/utils/money');

let passed = 0;
function it(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n  ${e.message}`);
    process.exitCode = 1;
  }
}

function freshStore() {
  const store = api.createStore();
  api.addItem(store, { sku: 'A-1', name: '键盘', price: '299.00', tags: ['外设'] });
  api.addItem(store, { sku: 'B-2', name: '显示器', price: '1200.00', tags: ['外设'] });
  api.addItem(store, { sku: 'C-3', name: '机箱', price: '99.50' });
  api.setStock(store, 'A-1', 50);
  api.setStock(store, 'B-2', 20);
  api.setStock(store, 'C-3', 100);
  return store;
}

it('money: toCents 支持字符串与数字', () => {
  assert.strictEqual(toCents('19.99'), 1999);
  assert.strictEqual(toCents(19.99), 1999);
  assert.strictEqual(toCents('1999'), 199900);
});

it('money: formatCents 补两位', () => {
  assert.strictEqual(formatCents(1999), '19.99');
  assert.strictEqual(formatCents(5), '0.05');
  assert.strictEqual(formatCents(0), '0.00');
});

it('money: applyRate 四舍五入到分', () => {
  assert.strictEqual(applyRate(120000, 95, 100), 114000);
  assert.strictEqual(applyRate(1001, 95, 100), 951); // 950.95 -> 951
});

it('小额单不打折', () => {
  const store = freshStore();
  const q = api.quote(store, [{ sku: 'A-1', qty: 2 }]);
  assert.strictEqual(q.subtotalCents, 59800);
  assert.strictEqual(q.totalCents, 59800);
  assert.strictEqual(q.discount, '无折扣');
});

it('1200 元单享 95 折', () => {
  const store = freshStore();
  const q = api.quote(store, [{ sku: 'B-2', qty: 1 }]);
  assert.strictEqual(q.subtotalCents, 120000);
  assert.strictEqual(q.totalCents, 114000);
  assert.strictEqual(q.discount, '95%');
});

it('6000 元单享 9 折', () => {
  const store = freshStore();
  const q = api.quote(store, [{ sku: 'B-2', qty: 5 }]);
  assert.strictEqual(q.subtotalCents, 600000);
  assert.strictEqual(q.totalCents, 540000);
  assert.strictEqual(q.discount, '90%');
});

it('多行合并计算', () => {
  const store = freshStore();
  const q = api.quote(store, [
    { sku: 'B-2', qty: 1 },
    { sku: 'A-1', qty: 2 },
  ]);
  assert.strictEqual(q.subtotalCents, 120000 + 59800);
  assert.strictEqual(q.totalCents, 170810); // 179800 * 0.95
});

it('库存不足要拦下来', () => {
  const store = freshStore();
  assert.throws(() => api.quote(store, [{ sku: 'B-2', qty: 999 }]), /库存不足/);
});

it('非法数量要拦下来', () => {
  const store = freshStore();
  assert.throws(() => api.quote(store, [{ sku: 'A-1', qty: 0 }]), /正整数/);
  assert.throws(() => api.quote(store, []), /非空数组/);
});

it('未注册商品要拦下来', () => {
  const store = freshStore();
  assert.throws(() => api.quote(store, [{ sku: 'Z-9', qty: 1 }]), /没有这个商品/);
});

it('checkout 会扣库存', () => {
  const store = freshStore();
  api.checkout(store, [{ sku: 'A-1', qty: 3 }]);
  assert.strictEqual(store.warehouse.qtyOf('A-1'), 47);
});

it('renderQuote 输出含应付行', () => {
  const store = freshStore();
  const text = api.renderQuote(store, [{ sku: 'C-3', qty: 4 }]);
  assert.match(text, /应付/);
  assert.match(text, /398\.00/); // 99.50 * 4
});

if (process.exitCode) {
  console.error('\n现有回归测试有失败');
} else {
  console.log(`✓ 现有回归测试全部通过（${passed} 条）`);
}
