'use strict';

const pad = require('./vendor/left-pad');

// 订单号统一补成 ORD-000042 这种 6 位
function orderCode(id) {
  return 'ORD-' + pad(String(id), 6, '0');
}

// 终端表格里对齐列宽
function cell(text, width) {
  return '[' + pad(text, width) + ']';
}

module.exports = { orderCode, cell };
