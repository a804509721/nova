'use strict';
const store = require('../cache/store');
const keys = require('../cache/keys');
function updateUser(id, patch) {
  const next = Object.assign({}, store.get(keys.userKey(id)) || {}, patch);
  store.set(keys.userKey(id), next);
  // 缓存里 user 已是新的，但 profile / summary 还是旧的
  return next;
}
module.exports = { updateUser };
