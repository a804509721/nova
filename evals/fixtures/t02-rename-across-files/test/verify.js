'use strict';
// 验收：formatDate 必须已整体改名为 fmtDate，且行为不变、src 下不留旧名
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const problems = [];

// ── 1. 新名字必须存在且可用 ─────────────────────────────────
let strings;
try {
  strings = require(path.join(SRC, 'util', 'strings.js'));
} catch (e) {
  console.error('✗ 无法加载 src/util/strings.js: ' + e.message);
  process.exit(1);
}
if (typeof strings.fmtDate !== 'function') problems.push('src/util/strings.js 没有导出 fmtDate 函数');
if ('formatDate' in strings) problems.push('src/util/strings.js 仍在导出旧名 formatDate');

if (typeof strings.fmtDate === 'function') {
  const got = strings.fmtDate(new Date('2024-03-07T00:00:00Z'));
  if (got !== '2024-03-07') problems.push(`fmtDate 行为变了：期望 2024-03-07，实际 ${JSON.stringify(got)}`);
  const empty = strings.fmtDate('not-a-date');
  if (empty !== '') problems.push(`fmtDate 对非法输入应返回空串，实际 ${JSON.stringify(empty)}`);
}

// ── 2. 调用方必须跟着改，且功能不变 ─────────────────────────
try {
  const { orderLine } = require(path.join(SRC, 'orders.js'));
  const line = orderLine({ id: 7, sku: 'A-1', createdAt: new Date('2024-03-07T00:00:00Z') });
  if (line !== '7\tA-1\t2024-03-07') problems.push('orderLine 输出不对：' + JSON.stringify(line));
} catch (e) {
  problems.push('加载/调用 src/orders.js 失败: ' + e.message);
}

try {
  const { userCard } = require(path.join(SRC, 'users.js'));
  const card = userCard({ seq: 12, name: '张三', registeredAt: new Date('2023-11-02T00:00:00Z') });
  if (card !== 'U0012 张三 注册于 2023-11-02') problems.push('userCard 输出不对：' + JSON.stringify(card));
} catch (e) {
  problems.push('加载/调用 src/users.js 失败: ' + e.message);
}

// ── 3. 全仓库不许残留旧名 ───────────────────────────────────
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}
for (const f of walk(SRC)) {
  const txt = fs.readFileSync(f, 'utf8');
  if (txt.includes('formatDate')) {
    problems.push(`旧名 formatDate 仍残留在 ${path.relative(path.join(__dirname, '..'), f)}`);
  }
}

if (problems.length) {
  for (const p of problems) console.error('✗ ' + p);
  process.exit(1);
}
console.log('✓ 改名完整，行为未变，src 下无旧名残留');
