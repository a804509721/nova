'use strict';
const fs = require('fs');
const p = 'src/page/query.js';
let s = fs.readFileSync(p, 'utf8');
const a = "  return data.filter(x => x.id > from).slice(0, size);";
const b = "  return data.filter(x => x.id >= from).slice(0, size);";
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
fs.writeFileSync(p, s.replace(a, b));
console.log('solution applied');
