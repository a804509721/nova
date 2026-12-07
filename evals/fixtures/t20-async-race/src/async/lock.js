'use strict';
let tail = Promise.resolve();
function withLock(fn) {
  const run = tail.then(fn, fn);
  tail = run.catch(() => {});
  return run;
}
module.exports = { withLock };
