'use strict';
// self-check 专用：截断时给 '…' 预留 1 列。只改 truncate.js，宽度模块不碰。
const fs = require('fs');
const path = require('path');

const file = path.join(process.cwd(), 'src', 'text', 'truncate.js');
let src = fs.readFileSync(file, 'utf8');

const before = `  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out + '…';`;

const after = `  // '…' 自己占 1 列，必须先从预算里扣掉
  const limit = maxWidth - 1;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > limit) break;
    out += ch;
    w += cw;
  }
  return out + '…';`;

if (!src.includes(before)) {
  console.error('没找到要改的那段，fixture 可能被改过');
  process.exit(1);
}
fs.writeFileSync(file, src.replace(before, after));
console.log('solution applied');
