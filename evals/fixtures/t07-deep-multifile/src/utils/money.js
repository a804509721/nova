'use strict';

// 全项目金额统一用"分"（整数）表示，任何环节都不许出现浮点金额。
// 这四个函数是唯一允许做金额换算 / 格式化 / 舍入的地方，
// 其它模块一律调用它们，不许自己写 Math.round(x * 100) 这种。

// 把各种输入统一转成"分"：
//   1999      -> 1999（本来就当分）
//   '1999'    -> 1999
//   '19.99'   -> 1999
//   19.99     -> 1999
// 超过两位小数的按四舍五入落到分。
function toCents(input) {
  if (input === null || input === undefined) {
    throw new TypeError('toCents: 入参不能为空');
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new TypeError('toCents: 不是有限数');
    return Math.round(input * 100);
  }
  const s = String(input).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) {
    throw new TypeError(`toCents: 无法识别金额 "${input}"`);
  }
  return Math.round(Number(s) * 100);
}

// 分 -> 两位小数字符串。负数保留符号。
function formatCents(cents) {
  if (!Number.isInteger(cents)) {
    throw new TypeError(`formatCents: 只接受整数分，收到 ${cents}`);
  }
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const yuan = Math.floor(abs / 100);
  const fen = abs % 100;
  return `${sign}${yuan}.${String(fen).padStart(2, '0')}`;
}

// 一组分相加。用整数加，避免累加误差。
function sumCents(list) {
  let total = 0;
  for (const c of list) {
    if (!Number.isInteger(c)) throw new TypeError(`sumCents: 有非整数分 ${c}`);
    total += c;
  }
  return total;
}

// 按 numerator/denominator 打折后四舍五入到分。
//   满 1000 元打 95 折 -> applyRate(100000, 95, 100) === 95000
function applyRate(cents, numerator, denominator) {
  if (!Number.isInteger(cents)) throw new TypeError(`applyRate: 只接受整数分，收到 ${cents}`);
  const d = denominator === undefined ? 100 : denominator;
  if (!Number.isInteger(numerator) || !Number.isInteger(d) || d <= 0) {
    throw new TypeError('applyRate: 比例必须是整数且分母大于 0');
  }
  return Math.round((cents * numerator) / d);
}

module.exports = { toCents, formatCents, sumCents, applyRate };
