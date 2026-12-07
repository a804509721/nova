'use strict';
const fs = require('fs');
const p = 'src/config/overlay.js';
let s = fs.readFileSync(p, 'utf8');
const a = '    merged[k] = v;';
const b = '    if (v !== undefined) merged[k] = v;';
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
fs.writeFileSync(p, s.replace(a, b));
console.log('solution applied');
