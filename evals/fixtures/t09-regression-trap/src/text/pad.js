'use strict';

const { displayWidth } = require('./width');

// 右侧补空格到指定显示宽度。已经够宽就原样返回，不截断。
function padRight(text, width) {
  const s = String(text == null ? '' : text);
  const w = displayWidth(s);
  if (w >= width) return s;
  return s + ' '.repeat(width - w);
}

module.exports = { padRight };
