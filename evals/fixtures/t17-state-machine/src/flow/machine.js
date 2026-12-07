'use strict';
const rules = require('./rules');
function transition(state, event) {
  const next = event === 'pay' ? 'paid' : event === 'ship' ? 'shipped' : 'cancelled';
  // 直接返回事件目标，没有核对 rules 里的合法跃迁
  return next;
}
module.exports = { transition };
