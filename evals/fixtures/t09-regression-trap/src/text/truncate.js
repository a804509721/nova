'use strict';

const { displayWidth } = require('./width');

// 按显示宽度截断，超出部分用 '…' 代替。
//
// 约定（见 docs/TRUNCATE.md）：
//   - 结果整体显示宽度不得超过 maxWidth
//   - 真的发生截断时才加 '…'，没截断就原样返回
//   - '…' 自己占 1 列，也算在 maxWidth 里
function truncateByWidth(text, maxWidth) {
  const s = String(text == null ? '' : text);
  if (displayWidth(s) <= maxWidth) return s;

  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

module.exports = { truncateByWidth };
