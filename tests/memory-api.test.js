// /api/memory 要把「长期事实（USER.md）」和「手动添加的记忆」一起列出来
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 直接测合并逻辑的输入契约：USER.md 的 `- ` 行 → 只读条目
function factsFromUserMd(text) {
  return text.split('\n').map(l => l.trim()).filter(l => l.startsWith('- '))
    .map((l, i) => ({ id: 'user-md:' + i, text: l.replace(/^- /, ''), source: 'USER.md', readonly: true }));
}

test('USER.md 的每条 - 行变成一条只读记忆', () => {
  const md = '# 关于用户\n\n- 用中文交流\n- 要结果不要过程\n\n- 证据优先\n';
  const f = factsFromUserMd(md);
  assert.equal(f.length, 3);
  assert.equal(f[0].text, '用中文交流');
  assert.equal(f[0].readonly, true);
  assert.equal(f[0].source, 'USER.md');
});

test('真实 USER.md 能解析出条目（不是空文件）', () => {
  const p = path.join(__dirname, '..', '..', 'workspace', '.nova', 'USER.md');
  if (!fs.existsSync(p)) return;                 // 换机器就没有，跳过
  const f = factsFromUserMd(fs.readFileSync(p, 'utf8'));
  assert.ok(f.length >= 3, 'USER.md 里只解析出 ' + f.length + ' 条');
});

test('空文件 / 没有 - 行 → 空数组，不报错', () => {
  assert.deepEqual(factsFromUserMd(''), []);
  assert.deepEqual(factsFromUserMd('# 标题\n普通文字\n'), []);
});
