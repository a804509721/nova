'use strict';

const { formatDate } = require('./util/strings');

// 一条订单的展示行
function orderLine(order) {
  return `${order.id}\t${order.sku}\t${formatDate(order.createdAt)}`;
}

module.exports = { orderLine };
