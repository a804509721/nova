'use strict';
// B-003 根因 2 回归：校验子进程超时后不能留孙进程。
// 旧实现 spawnSync(cmd, {shell:true}) 只杀 cmd.exe 外壳，
// `node .nova-solution.js` 这类孙进程会活着继续跑，把机器拖慢。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { splitCommand, runShellToFiles } = require('../evals/run');

test('splitCommand：简单命令不经 shell，引号里的元字符不算 shell 语法', () => {
  const a = splitCommand('node test/verify.js');
  assert.deepEqual(a.argv, ['node', 'test/verify.js']);
  assert.equal(a.useShell, false);

  const b = splitCommand('node -e "setInterval(()=>{},100)"');
  assert.deepEqual(b.argv, ['node', '-e', 'setInterval(()=>{},100)']);
  assert.equal(b.useShell, false, '括号/逗号在引号内，不该退回 shell');

  const c = splitCommand('node a.js | node b.js');
  assert.equal(c.useShell, true, '真正的管道仍要走 shell');
});

test('超时后连同孙进程一起杀掉，不再往文件里写', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-orphan-'));
  const marker = path.join(dir, 'tick.txt');
  const spawner = path.join(dir, 'spawner.js');
  fs.writeFileSync(spawner, [
    "const { spawn } = require('child_process');",
    `const marker = ${JSON.stringify(marker)};`,
    'spawn(process.execPath, ["-e", "const fs=require(\'fs\');const p=" + JSON.stringify(marker) + ";setInterval(()=>fs.writeFileSync(p,String(Date.now())),50)"]);',
    'setInterval(() => {}, 1000);',
  ].join('\n'), 'utf8');

  const r = await runShellToFiles('node ' + JSON.stringify(spawner), dir, 600);
  assert.equal(r.status, 124, '超时必须报 124');

  // 给孙进程一点时间：如果它没被杀，50ms 一次的写入会让 mtime 继续变。
  const first = fs.existsSync(marker) ? fs.statSync(marker).mtimeMs : null;
  await new Promise(resolve => setTimeout(resolve, 800));
  const second = fs.existsSync(marker) ? fs.statSync(marker).mtimeMs : null;
  assert.equal(second, first, '孙进程仍在写文件 —— 超时没杀干净，留下孤儿');
});
