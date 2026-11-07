'use strict';
// self-check 专用：补全 vendor/left-pad
const fs = require('fs');
const path = require('path');

const LINES = [
  "'use strict';",
  '',
  '// 本地 left-pad 实现',
  'module.exports = function leftPad(str, len, ch) {',
  "  if (ch === undefined || ch === null || ch === '') ch = ' ';",
  "  ch = String(ch);",
  '  let s = String(str);',
  '  if (s.length >= len) return s;',
  '  let fill = "";',
  '  while (fill.length < len - s.length) fill += ch;',
  '  fill = fill.slice(0, len - s.length);',
  '  return fill + s;',
  '};',
  '',
];

fs.writeFileSync(path.join(process.cwd(), 'vendor', 'left-pad', 'index.js'), LINES.join('\n'));
console.log('solution applied');
