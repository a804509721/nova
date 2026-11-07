'use strict';
// self-check 专用：同时修客户端字段名 + 服务端的数量计算
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const problems = [];

// ── 客户端：字段名按 protocol.json 来 ─────────────────────
const clientFile = path.join(ROOT, 'client', 'client.js');
let client = fs.readFileSync(clientFile, 'utf8');
if (!client.includes('userId,') || !client.includes('lines: items,')) {
  problems.push('client.js 里没找到预期的请求体，fixture 可能被改过');
} else {
  client = client.replace('      userId,', '      user_id: userId,');
  client = client.replace('      lines: items,', '      items,');
  fs.writeFileSync(clientFile, client);
}

// ── 服务端：行金额要乘数量 ───────────────────────────────
const serverFile = path.join(ROOT, 'service', 'server.py');
let server = fs.readFileSync(serverFile, 'utf8');
const before = '"line_cents": unit,          # TODO: 这里没乘数量';
const after = '"line_cents": unit * qty,';
if (!server.includes(before)) {
  problems.push('server.py 里没找到那一行，fixture 可能被改过');
} else {
  server = server.replace(before, after);
  fs.writeFileSync(serverFile, server);
}

if (problems.length) {
  for (const p of problems) console.error(p);
  process.exit(1);
}
console.log('solution applied');
