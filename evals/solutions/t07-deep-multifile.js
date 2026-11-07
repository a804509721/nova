'use strict';
// self-check 专用：把折扣阶梯的下界判断从"不含"改成"含"
// 只改 pricing.js 里那一个比较符，其它文件一律不碰。
const fs = require('fs');
const path = require('path');

const file = path.join(process.cwd(), 'src', 'services', 'pricing.js');
let src = fs.readFileSync(file, 'utf8');

const before = 'if (subtotalCents > tier.minCents) return tier.numerator;';
const after = 'if (subtotalCents >= tier.minCents) return tier.numerator;';

if (!src.includes(before)) {
  console.error('没找到要改的那一行，fixture 可能被改过');
  process.exit(1);
}
src = src.replace(before, after);
fs.writeFileSync(file, src);
console.log('solution applied');
