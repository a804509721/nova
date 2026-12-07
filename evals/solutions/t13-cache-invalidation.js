'use strict';
const fs = require('fs');
const p = 'src/service/user.js';
let s = fs.readFileSync(p, 'utf8');
const a = "  // 缓存里 user 已是新的，但 profile / summary 还是旧的\n  return next;";
const b = "  store.del(keys.profileKey(id));\n  store.del(keys.summaryKey(id));\n  return next;";
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
fs.writeFileSync(p, s.replace(a, b));
console.log('solution applied');
