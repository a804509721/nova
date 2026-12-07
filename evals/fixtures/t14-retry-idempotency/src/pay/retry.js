'use strict';
const { charge } = require('./client');
let seq = 0;
function payWithRetry(amount, times) {
  let last;
  for (let i = 0; i < times; i++) {
    last = charge('try-' + (++seq), amount);
  }
  return last;
}
module.exports = { payWithRetry };
