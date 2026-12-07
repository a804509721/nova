'use strict';
const base = require('./base');
function merge(overrides) {
  const merged = Object.assign({}, base);
  for (const [k, v] of Object.entries(overrides || {})) {
    // 没设置的环境变量读出来是 undefined
    merged[k] = v;
  }
  return merged;
}
module.exports = { merge };
