'use strict';
const fs = require('fs');
const p = 'src/auth/check.js';
let s = fs.readFileSync(p, 'utf8');
const a = "  return perms.includes('read') || perms.includes(action);";
const b = "  return perms.includes(action);";
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
fs.writeFileSync(p, s.replace(a, b));
console.log('solution applied');
