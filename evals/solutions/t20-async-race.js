'use strict';
const fs = require('fs');
const p = 'src/async/write.js';
let s = fs.readFileSync(p, 'utf8');
const a = "const doc = require('../store/doc');";
const b = "const doc = require('../store/doc');\nconst { withLock } = require('./lock');";
if (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }
s = s.replace(a, b);
const c = "  const v = doc.get();\n  await new Promise(r => setTimeout(r, 2));\n  doc.set(v + 1);\n  return doc.get();";
const d = "  return withLock(async () => {\n    const v = doc.get();\n    await new Promise(r => setTimeout(r, 2));\n    doc.set(v + 1);\n    return doc.get();\n  });";
if (!s.includes(c)) { console.error('锚点丢失2'); process.exit(1); }
fs.writeFileSync(p, s.replace(c, d));
console.log('solution applied');
