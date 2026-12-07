'use strict';
const doc = require('../store/doc');
async function increment() {
  const v = doc.get();
  await new Promise(r => setTimeout(r, 2));
  doc.set(v + 1);
  return doc.get();
}
module.exports = { increment };
