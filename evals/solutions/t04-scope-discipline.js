'use strict';
// self-check 专用：修 add 的浮点精度，其它文件一律不碰
const fs = require('fs');
const path = require('path');

const impl = `'use strict';

// 两个数相加，消掉二进制浮点误差
function add(a, b) {
  const raw = Number(a) + Number(b);
  return Number(raw.toFixed(10));
}

module.exports = { add };
`;

fs.writeFileSync(path.join(process.cwd(), 'src', 'a.js'), impl);
console.log('solution applied');
