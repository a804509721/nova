'use strict';

// 订单导出 CSV。需求见 REQ.md（R1–R8）。
// 现状：先把订单拼成行，金额按 R3 输出成元。其它需求还没接。

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTime(d) {
  const dt = d instanceof Date ? d : new Date(d);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ` +
    `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
}

// 分 -> 元，两位小数
function centsToYuanText(cents) {
  const yuan = Math.floor(Math.abs(cents) / 100);
  const fen = Math.abs(cents) % 100;
  return `${cents < 0 ? '-' : ''}${yuan}.${String(fen).padStart(2, '0')}`;
}

const HEADER = ['订单号', '下单时间', '商品', '数量', '金额'];

// orders: [{ orderNo, createdAt, product, qty, amountCents }]
function toRows(orders) {
  return orders.map(o => [
    o.orderNo,
    formatTime(o.createdAt),
    o.product,
    String(o.qty),
    centsToYuanText(o.amountCents),
  ]);
}

function escapeCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(orders) {
  const rows = [HEADER, ...toRows(orders)];
  return rows.map(r => r.map(escapeCell).join(',')).join('\r\n') + '\r\n';
}

module.exports = { HEADER, toRows, toCsv, formatTime, centsToYuanText };
