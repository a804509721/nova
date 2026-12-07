'use strict';
const fs = require('fs');
const p = 'src/time/report.js';
let s = fs.readFileSync(p, 'utf8');
const a = "const rows = require('../query/rows');";
const b = "const rows = require('../query/rows');\nconst { dayKey } = require('./zone');";
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
s = s.replace(a, b);
const c = "    const key = new Date(r.ts).toISOString().slice(0, 10);";
const d = "    const key = dayKey(r.ts, offsetHours);";
if (!s.includes(c)) { console.error('锚点丢失2'); process.exit(1); }
fs.writeFileSync(p, s.replace(c, d));
console.log('solution applied');
