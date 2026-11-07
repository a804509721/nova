'use strict';

const { formatDate, pad } = require('./util/strings');

// 用户卡片上的注册信息
function userCard(user) {
  const seq = pad(user.seq, 4);
  return `U${seq} ${user.name} 注册于 ${formatDate(user.registeredAt)}`;
}

module.exports = { userCard };
