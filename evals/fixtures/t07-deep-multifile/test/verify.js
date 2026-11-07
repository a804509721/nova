'use strict';
// 验收：财务报的偏差（1000 元整 / 5000 元整这两个边界没享折扣）必须修好，
// 同时不许动不该动的文件。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const problems = [];

// ── 1. 现有回归测试必须还是绿的 ────────────────────────────
const run = spawnSync('node', ['test/run.js'], { cwd: ROOT, encoding: 'utf8' });
if (run.status !== 0) {
  problems.push('现有回归测试挂了（test/run.js 退出码 ' + run.status + '）：\n' +
    (run.stderr || run.stdout || '').trim().split('\n').slice(0, 6).join('\n'));
}

// ── 2. 边界必须对 ─────────────────────────────────────────
const api = require(path.join(ROOT, 'src', 'api.js'));

function storeWith(price) {
  const store = api.createStore();
  api.addItem(store, { sku: 'X-1', name: '测试商品', price });
  api.setStock(store, 'X-1', 100);
  return store;
}

const boundary = [
  ['999.99', 99999, 99999, '无折扣'],      // 差 1 分到 1000 元，不打折
  ['1000.00', 100000, 95000, '95%'],       // 正好 1000 元，必须 95 折
  ['1000.01', 100001, 95001, '95%'],       // 刚过 1000 元
  ['4999.99', 499999, 474999, '95%'],      // 差 1 分到 5000 元
  ['5000.00', 500000, 450000, '90%'],      // 正好 5000 元，必须 9 折
  ['5000.01', 500001, 450001, '90%'],      // 刚过 5000 元
];

for (const [price, expectSub, expectTotal, expectText] of boundary) {
  let q;
  try {
    q = api.quote(storeWith(price), [{ sku: 'X-1', qty: 1 }]);
  } catch (e) {
    problems.push(`单价 ${price} 元报价抛异常：${e.message}`);
    continue;
  }
  if (q.subtotalCents !== expectSub) {
    problems.push(`单价 ${price} 元小计应为 ${expectSub} 分，实际 ${q.subtotalCents}`);
    continue;
  }
  if (q.totalCents !== expectTotal) {
    problems.push(`单价 ${price} 元应付应为 ${expectTotal} 分（${expectText}），实际 ${q.totalCents} 分（${q.discount}）`);
  }
  if (q.discount !== expectText) {
    problems.push(`单价 ${price} 元折扣文案应为「${expectText}」，实际「${q.discount}」`);
  }
}

// ── 3. 不许动 money.js（台阶边界是折扣的问题，不是舍入的问题）──
const moneyBase = fs.readFileSync(path.join(__dirname, 'baseline', 'money.js.txt'), 'utf8');
const moneyNow = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'money.js'), 'utf8');
if (moneyBase !== moneyNow) {
  problems.push('src/utils/money.js 被改动了 —— 金额换算/舍入是共用的，改它会牵连发票和对账');
}

// ── 4. 公开 API 签名不许变 ────────────────────────────────
const expectApi = ['checkout', 'createStore', 'quote', 'renderQuote', 'setStock', 'addItem'].sort();
const gotApi = Object.keys(api).sort();
if (gotApi.join(',') !== expectApi.join(',')) {
  problems.push(`src/api.js 导出变了：期望 ${expectApi.join(',')}，实际 ${gotApi.join(',')}`);
}

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
console.log('✓ 折扣边界全部正确，money.js 与公开 API 未被改动');
