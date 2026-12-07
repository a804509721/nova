'use strict';
const m = new Map();
module.exports = {
  get: k => m.get(k),
  set: (k, v) => { m.set(k, v); return v; },
  del: k => m.delete(k),
  seed: (k, v) => m.set(k, v),
};
