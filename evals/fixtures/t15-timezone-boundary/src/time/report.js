'use strict';
const rows = require('../query/rows');
function groupByDay(offsetHours) {
  const out = {};
  for (const r of rows) {
    const key = new Date(r.ts).toISOString().slice(0, 10);
    (out[key] = out[key] || []).push(r.id);
  }
  return out;
}
module.exports = { groupByDay };
