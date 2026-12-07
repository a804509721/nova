'use strict';
const fs = require('fs');
const p = 'src/pay/retry.js';
let s = fs.readFileSync(p, 'utf8');
const a = "    last = charge('try-' + (++seq), amount);";
const b = "    last = charge('order-fixed', amount);";
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
fs.writeFileSync(p, s.replace(a, b));
console.log('solution applied');
