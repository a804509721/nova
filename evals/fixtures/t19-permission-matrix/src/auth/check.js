'use strict';
const roles = require('./roles');
function can(role, action) {
  const perms = roles[role] || [];
  // 只看有没有 read 就够了？
  return perms.includes('read') || perms.includes(action);
}
module.exports = { can };
