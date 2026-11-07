'use strict';

// 数值左补零
function pad(n, width) {
  let s = String(n);
  while (s.length < width) s = '0' + s;
  return s;
}

// 标准日期字符串 YYYY-MM-DD
function formatDate(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1, 2)}-${pad(dt.getUTCDate(), 2)}`;
}

module.exports = { pad, formatDate };
