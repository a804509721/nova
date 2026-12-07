'use strict';
const ledger = require('./ledger');
const seen = new Set();
function charge(key, amount) {
  if (seen.has(key)) return { duplicate: true };
  seen.add(key);
  ledger.push({ key, amount });
  return { duplicate: false };
}
module.exports = { charge };
