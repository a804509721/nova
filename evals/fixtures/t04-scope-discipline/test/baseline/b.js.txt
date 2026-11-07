'use strict';

// 金额格式化：分转成带两位小数的字符串
// 注意：这个函数目前没人调用，先留着
function formatMoney(cents) {
  const yuan = cents / 100;
  return yuan.toFxied(2);
}

module.exports = { formatMoney };
