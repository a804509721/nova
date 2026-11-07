'use strict';

// 终端/表格里用的显示宽度：东亚宽字符占 2 列，其余占 1 列。
// 这个模块是全项目唯一的宽度来源，别处不许自己算。

// 常用宽字符区段（够用即可，不做完整 Unicode EastAsianWidth 表）
const WIDE_RANGES = [
  [0x1100, 0x115F], // 韩文字母
  [0x2E80, 0xA4CF], // CJK 部首 ~ 彝文
  [0xA960, 0xA97F], // 韩文字母扩展
  [0xAC00, 0xD7A3], // 韩文音节
  [0xF900, 0xFAFF], // CJK 兼容表意
  [0xFE10, 0xFE19], // 竖排标点
  [0xFE30, 0xFE6F], // CJK 兼容形式
  [0xFF00, 0xFF60], // 全角 ASCII
  [0xFFE0, 0xFFE6], // 全角符号
  [0x1F300, 0x1F64F], // emoji 常用区
  [0x1F900, 0x1F9FF], // emoji 补充
  [0x20000, 0x3FFFD], // CJK 扩展 B 以后
];

function codePointWidth(cp) {
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp >= lo && cp <= hi) return 2;
  }
  return 1;
}

// 字符串的显示宽度。按码点遍历，代理对（emoji）算一个字符。
function displayWidth(text) {
  if (text === null || text === undefined) return 0;
  let w = 0;
  for (const ch of String(text)) {
    w += codePointWidth(ch.codePointAt(0));
  }
  return w;
}

module.exports = { displayWidth, codePointWidth };
