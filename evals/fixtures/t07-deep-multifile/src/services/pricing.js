'use strict';

const { applyRate, sumCents } = require('../utils/money');

// ---------------------------------------------------------------------------
// 折扣阶梯
//
// 判据是"折扣前小计"（分），每个档位的区间是【含下界、不含上界】：
//
//     [0,      100000)   不打折            0 ~ 999.99 元
//     [100000, 500000)   95 折             1000 ~ 4999.99 元
//     [500000, +∞)       9 折              5000 元及以上
//
// 也就是说小计 100000 分（1000 元整）必须享 95 折，
// 小计 500000 分（5000 元整）必须享 9 折。财务对这两条边界特别较真。
// ---------------------------------------------------------------------------
const TIERS = [
  { minCents: 500000, numerator: 90 },
  { minCents: 100000, numerator: 95 },
];

// 返回该小计适用的折扣分子（分母固定 100）。100 表示不打折。
function discountNumerator(subtotalCents) {
  for (const tier of TIERS) {
    if (subtotalCents > tier.minCents) return tier.numerator;
  }
  return 100;
}

// 折扣率，直接用给人看的字符串，比如 '95%' / '无折扣'
function discountText(subtotalCents) {
  const n = discountNumerator(subtotalCents);
  return n === 100 ? '无折扣' : `${n}%`;
}

// 折扣后的应付金额（分）
function payableCents(subtotalCents) {
  return applyRate(subtotalCents, discountNumerator(subtotalCents), 100);
}

// 一组行的行小计之和
function subtotalOf(lines) {
  return sumCents(lines.map(l => l.lineCents));
}

module.exports = {
  TIERS,
  discountNumerator,
  discountText,
  payableCents,
  subtotalOf,
};
