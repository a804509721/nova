'use strict';
const fs = require('fs');
const p = 'src/csv/row.js';
let s = fs.readFileSync(p, 'utf8');
const lines = s.split('\n');
const i = lines.findIndex(l => l.indexOf('只挡了逗号') >= 0);
if (i < 0) { console.error('锚点丢失'); process.exit(1); }
lines.splice(i, 1, '  const { quote } = require("./quote");');
const j = lines.findIndex(l => l.indexOf('fields.map(') >= 0);
if (j < 0) { console.error('锚点丢失2'); process.exit(1); }
lines.splice(j, 1, '  return fields.map(quote).join(",");');
fs.writeFileSync(p, lines.join('\n'));
console.log('solution applied');