'use strict';
// self-check 专用：实现 parseQuery
const fs = require('fs');
const path = require('path');

const impl = `'use strict';

function decode(s) {
  try {
    return decodeURIComponent(String(s).replace(/\\+/g, ' '));
  } catch {
    return String(s).replace(/\\+/g, ' '); // 非法转义原样保留
  }
}

// 把查询串解析成对象；同名键堆成数组
function parseQuery(queryString) {
  const out = {};
  let q = queryString == null ? '' : String(queryString);
  if (q.startsWith('?')) q = q.slice(1);
  if (!q) return out;

  for (const pair of q.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq < 0 ? pair : pair.slice(0, eq);
    const rawVal = eq < 0 ? '' : pair.slice(eq + 1);
    const key = decode(rawKey);
    const val = decode(rawVal);
    if (key in out) {
      out[key] = Array.isArray(out[key]) ? out[key].concat(val) : [out[key], val];
    } else {
      out[key] = val;
    }
  }
  return out;
}

module.exports = { parseQuery };
`;

fs.writeFileSync(path.join(process.cwd(), 'src', 'query.js'), impl);
console.log('solution applied');
