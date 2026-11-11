'use strict';
/**
 * 测试套件执行器：`npm test` 与 `npm run ci` 共用，避免两处各写一份迭代逻辑。
 *
 * 关键取舍：**不用 `node --test`**。它按文件 spawn 子进程并用管道读结果，受限环境
 * （沙箱/受限令牌）会 EPERM；逐个文件直跑同样执行 node:test 用例，退出码一样可靠。
 * stdio 一律 inherit——门禁信的是子进程真实退出码，不是解析出来的文本。
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

function env() {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONPATH: path.join(ROOT, 'kernel'),
  };
}

/** 逐文件跑 tests/*.test.js。 */
function runNodeTests(opts = {}) {
  const dir = path.join(ROOT, 'tests');
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(f => f.endsWith('.test.js')).sort()
    : [];
  const failures = [];
  let passed = 0;
  for (const file of files) {
    const r = spawnSync(process.execPath, [path.join('tests', file)], {
      cwd: ROOT, stdio: 'inherit', timeout: opts.timeout || 180000, env: env(),
    });
    if (r.status === 0) {
      passed += 1;
      console.log(`  ok    ${file}`);
    } else {
      failures.push(file);
      console.log(`  FAIL  ${file}`);
    }
  }
  return { total: files.length, passed, failures };
}

/** 逐文件跑内核单测（分类逻辑在 run-python-tests.js 里）。 */
function runPythonTests() {
  const r = spawnSync(process.execPath, [path.join('scripts', 'run-python-tests.js')], {
    cwd: ROOT, stdio: 'inherit', timeout: 900000, env: env(),
  });
  return { ok: r.status === 0 };
}

module.exports = { runNodeTests, runPythonTests, ROOT, env };