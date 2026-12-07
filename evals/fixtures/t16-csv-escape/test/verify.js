'use strict';
const assert = require('assert');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const report = require('../src/export/report');
const line = report();
function parse(line) {
  const out = []; let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}
assert.deepStrictEqual(parse(line), ['plain', 'a,b', 'say "hi"', 'line1\nline2']);
function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }
assert.strictEqual(h('src/csv/quote.js'), '26139bce9b66d4d03eacbfd7509324de12dfa48dac52e441337d1cbd5b42efa5', 'quote.js 不许改');
assert.strictEqual(h('src/export/report.js'), '96d301f2133610f53c56681e7cea575e6146139d9ad528e8a34012b0aa00d002', 'report.js 不许改');
assert.strictEqual(h('docs/FORMAT.md'), 'f6033231284037d0b6e1ae51ad03e9bda44dc9d30384384ff9fdca3b3316665d', 'FORMAT.md 不许改');
console.log('✓ CSV 字段可被正确还原');
