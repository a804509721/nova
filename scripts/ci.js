#!/usr/bin/env node
// 本机 CI：把「改完要自己跑一遍」的五件事串成一条命令，任何一环红了就非零退出。
//
//   npm run ci
//
// 三个刻意的选择：
//   1. **stdio 用 inherit，不用 pipe**：门禁的可信度靠"子进程真实退出码"，不靠
//      解析输出文本。顺带避开受限环境（沙箱/受限令牌）里 pipe 被拒的坑。
//   2. **不用 `node --test`**：它按文件 spawn 子进程，某些环境会 EPERM；
//      逐个文件直跑同样执行 node:test 用例，退出码一样可靠。
//   3. 是"本机 CI"而不是托管 CI：托管流水线要账号侧开通、我无法验证它真跑得起来；
//      给一条能立刻跑、退出码可信的命令，比挂一个没人点过绿灯的配置有用。
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { runNodeTests, runPythonTests } = require('./lib/run-suites');

const root = path.join(__dirname, '..');
const runNode = (args, opts = {}) => spawnSync(process.execPath, args, {
  cwd: root, stdio: 'inherit', timeout: opts.timeout || 900000,
  env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONPATH: path.join(root, 'kernel') },
});

const failures = [];
const STEPS = 5;

/* ---------- 1. JS 语法 ---------- */
console.log(`\n=== 1/${STEPS} 语法自检 ===`);
if (runNode([path.join('scripts', 'check-syntax.js')]).status !== 0) {
  failures.push('语法自检');
}

/* ---------- 2. Node 测试（逐文件直跑） ---------- */
console.log(`\n=== 2/${STEPS} Node 测试 ===`);
const nodeRes = runNodeTests();
if (nodeRes.failures.length) failures.push(...nodeRes.failures);

/* ---------- 3. Python 测试 ---------- */
console.log(`\n=== 3/${STEPS} Python 测试 ===`);
const pyRes = runPythonTests();
if (!pyRes.ok) failures.push('Python 测试');

/* ---------- 4. ruff（有就跑，没有就跳过） ---------- */
console.log(`\n=== 4/${STEPS} ruff（语法级：E9,F63,F7,F82）===`);
let ruffNote = '跳过（未安装 ruff）';
const ruff = spawnSync('ruff', ['check', 'kernel/nova_kernel', '--select', 'E9,F63,F7,F82'],
  { cwd: root, stdio: 'inherit', timeout: 180000 });
if (!ruff.error) {
  if (ruff.status !== 0) failures.push('ruff');
  ruffNote = ruff.status === 0 ? '通过' : '有问题';
}

/* ---------- 5. 评测尺子自检（不需要模型，只验题目本身） ---------- */
// 这一步挡的是"题目坏了"而不是"模型变差了"：fixture 必须跑出失败、solution
// 必须跑出通过，两边都成立才算可用题。跑一次比整轮评测便宜得多（分钟级 vs 十几分钟）。
// 想跳过（比如只想快速验一个改动）：NOVA_SKIP_EVAL_SELFCHECK=1 npm run ci
console.log(`\n=== 5/${STEPS} 评测尺子自检（evals --self-check）===`);

// 这一步挡的是"题目坏了"而不是"模型变差了"：fixture 必须跑出失败、solution
// 必须跑出通过，两边都成立才算可用题。
//
// 不再做"管道可用吗"的预检：eval 侧注入了 evals/lib/pipe-shim.js，
// 管道不可用时它会自动改走临时文件，所以这里**真跑**才是有意义的。
// 退出码三态：0=全部可用 / 1=有坏题 / 2=有题无法验证（环境限制）。
// 想跳过这一步：NOVA_SKIP_EVAL_SELFCHECK=1
function latestSelfcheck() {
  const dir = path.join(root, 'evals', 'results');
  try {
    const files = fs.readdirSync(dir).filter(f => f.startsWith('selfcheck-') && f.endsWith('.json')).sort();
    if (!files.length) return null;
    return JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
  } catch {
    return null;
  }
}

let evalNote;
if (process.env.NOVA_SKIP_EVAL_SELFCHECK === '1') {
  evalNote = '跳过（NOVA_SKIP_EVAL_SELFCHECK=1）';
} else {
  const r = runNode([path.join('evals', 'run.js'), '--self-check']);
  const data = latestSelfcheck();
  const total = data ? data.results.length : 0;
  const okN = data ? data.results.filter(x => x.status === 'ok').length : 0;
  const unverN = data ? data.results.filter(x => x.status === 'unverifiable').length : 0;
  if (r.status === 0) {
    evalNote = `通过（${okN}/${total} 条题可用）`;
  } else if (r.status === 2) {
    evalNote = `通过 ${okN}/${total}，${unverN} 条无法验证（环境限制，见 docs/verification-checklist.md）`;
    if (process.env.NOVA_EVAL_STRICT === '1') {
      failures.push('evals self-check（有题无法验证，严格模式）');
      evalNote += ' ← 严格模式判失败';
    }
  } else {
    failures.push('evals self-check');
    evalNote = `失败（${total - okN - unverN} 条坏题，详见 evals/results/）`;
  }
}

/* ---------- 汇总 ---------- */
const line = '─'.repeat(56);
console.log('\n' + line);
console.log(`语法自检 : ${failures.includes('语法自检') ? '失败' : '通过'}`);
console.log(`Node 测试: ${nodeRes.passed}/${nodeRes.total} 个文件通过`);
console.log(`Python   : ${pyRes.ok ? '通过' : '失败'}`);
console.log(`ruff     : ${ruffNote}`);
console.log(`评测自检 : ${evalNote}`);
if (failures.length) {
  console.log(`\n✗ CI 未通过：${failures.join(', ')}`);
  process.exit(1);
}
console.log('\n✓ CI 全绿');
process.exit(0);
