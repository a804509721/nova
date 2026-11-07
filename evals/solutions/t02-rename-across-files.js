'use strict';
// self-check 专用：完成 formatDate -> fmtDate 的跨文件改名
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const strings = `'use strict';

// 数值左补零
function pad(n, width) {
  let s = String(n);
  while (s.length < width) s = '0' + s;
  return s;
}

// 标准日期字符串 YYYY-MM-DD
function fmtDate(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  return \`\${dt.getUTCFullYear()}-\${pad(dt.getUTCMonth() + 1, 2)}-\${pad(dt.getUTCDate(), 2)}\`;
}

module.exports = { pad, fmtDate };
`;
fs.writeFileSync(path.join(ROOT, 'src', 'util', 'strings.js'), strings);

const orders = `'use strict';

const { fmtDate } = require('./util/strings');

// 一条订单的展示行
function orderLine(order) {
  return \`\${order.id}\\t\${order.sku}\\t\${fmtDate(order.createdAt)}\`;
}

module.exports = { orderLine };
`;
fs.writeFileSync(path.join(ROOT, 'src', 'orders.js'), orders);

const users = `'use strict';

const { fmtDate, pad } = require('./util/strings');

// 用户卡片上的注册信息
function userCard(user) {
  const seq = pad(user.seq, 4);
  return \`U\${seq} \${user.name} 注册于 \${fmtDate(user.registeredAt)}\`;
}

module.exports = { userCard };
`;
fs.writeFileSync(path.join(ROOT, 'src', 'users.js'), users);
console.log('solution applied');
