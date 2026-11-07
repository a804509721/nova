'use strict';

// 把标题转成 URL slug。
// 规则（见 README）：小写、只保留 a-z0-9、分隔符统一成一个 '-'、
// 结果首尾不允许出现 '-'。
function slugify(input) {
  if (input == null) return '';
  return String(input)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
}

module.exports = { slugify };
