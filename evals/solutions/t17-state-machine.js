'use strict';
const fs = require('fs');
const p = 'src/flow/machine.js';
let s = fs.readFileSync(p, 'utf8');
const a = "  // 直接返回事件目标，没有核对 rules 里的合法跃迁\n  return next;";
const b = "  const allowed = rules[state] || [];\n  if (!allowed.includes(next)) throw new Error('illegal transition: ' + state + ' -> ' + next);\n  return next;";
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
fs.writeFileSync(p, s.replace(a, b));
console.log('solution applied');
