'use strict';
// 内核入口解析（kernel-entry.js）回归。
//
// 钉的是两个真实踩过的坑：
//   1. `.venv` 里的 nova-acp.exe 垫片"存在但执行被拒"→ 一用就 WinError 5。
//      所以入口不能只赌垫片，要能退到 scripts/run-acp.py。
//   2. workingPython() 的缓存哨兵写成了 `let _py = null`，第一次调用直接命中
//      "已探测且没有"的分支 → 永远退回垫片，日志里 how=venv-shim。
//      这个 bug 不报错、不崩，只是静默走错路 —— 必须靠测试钉住。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ENTRY_FILE = path.join(__dirname, '..', 'apps', 'shell', 'src', 'kernel-entry.js');

function freshEntry() {
  // 每次都重新 require：模块内缓存了探测结果，跨用例会互相污染
  delete require.cache[require.resolve(ENTRY_FILE)];
  return require(ENTRY_FILE);
}

test('源码守卫：workingPython 的缓存哨兵必须是 undefined 而不是 null', () => {
  const src = fs.readFileSync(ENTRY_FILE, 'utf8');
  assert.ok(!/let\s+_py\s*=\s*null\s*;/.test(src),
    'let _py = null 会让第一次调用直接返回「没有 Python」，静默退回 .exe 垫片');
  assert.match(src, /let\s+_py\s*;/, '应当是 `let _py;`（undefined = 未探测）');
});

test('workingPython：探测到可用解释器时返回 argv 数组', () => {
  const { workingPython } = freshEntry();
  const py = workingPython();
  assert.ok(Array.isArray(py) && py.length >= 1,
    '当前环境有 Python（venv 或随包分发的），探测不该返回空；实际: ' + JSON.stringify(py));
  assert.ok(!py.some(x => x === null), 'argv 里不该有 null');
});

test('kernelEntry：优先 run-acp.py 而不是 .venv 垫片（垫片可能被执行策略拒掉）', () => {
  const prevBin = process.env.NOVA_ACP_BIN;
  const prevArgs = process.env.NOVA_ACP_ARGS;
  delete process.env.NOVA_ACP_BIN;
  delete process.env.NOVA_ACP_ARGS;
  try {
    const { kernelEntry, RUN_ACP } = freshEntry();
    const e = kernelEntry();
    if (!fs.existsSync(RUN_ACP)) {
      // 没有 run-acp.py 时退到垫片/PATH 是合理的
      assert.notStrictEqual(e.how, 'run-acp.py');
      return;
    }
    assert.strictEqual(e.how, 'run-acp.py', '有 run-acp.py 且有 Python 时应选它；实际 how=' + e.how);
    assert.ok(e.args.some(a => a.endsWith('run-acp.py')), '参数里要带 run-acp.py');
    assert.ok(!/nova-acp(\.exe)?$/i.test(e.bin), '不该再指向可执行垫片');
  } finally {
    if (prevBin !== undefined) process.env.NOVA_ACP_BIN = prevBin;
    if (prevArgs !== undefined) process.env.NOVA_ACP_ARGS = prevArgs;
  }
});

test('kernelEntry：NOVA_ACP_BIN/ARGS 显式指定时完全听用户的', () => {
  const prevBin = process.env.NOVA_ACP_BIN;
  const prevArgs = process.env.NOVA_ACP_ARGS;
  process.env.NOVA_ACP_BIN = '/custom/python';
  process.env.NOVA_ACP_ARGS = '-m nova_kernel.core.acp_server --log-level INFO';
  try {
    const e = freshEntry().kernelEntry();
    assert.strictEqual(e.bin, '/custom/python');
    assert.deepStrictEqual(e.args, ['-m', 'nova_kernel.core.acp_server', '--log-level', 'INFO']);
    assert.match(e.how, /env/);
  } finally {
    if (prevBin === undefined) delete process.env.NOVA_ACP_BIN; else process.env.NOVA_ACP_BIN = prevBin;
    if (prevArgs === undefined) delete process.env.NOVA_ACP_ARGS; else process.env.NOVA_ACP_ARGS = prevArgs;
  }
});

test('scripts/run-acp.py 能独立跑起来（--help 退出码 0）', (t) => {
  const { RUN_ACP, workingPython } = freshEntry();
  if (!fs.existsSync(RUN_ACP)) return; // 分支裁剪：没有该入口就不测
  const py = workingPython();
  if (!py) return;
  // 环境守卫：本机没装内核 venv 时（ModuleNotFoundError: aiosqlite 等）这是环境缺口不是回归，
  // 明确跳过而非假红；有完整环境（服务器 / .nova-test-deps）时照常跑。
  const { spawnSync } = require('node:child_process');
  const probe = spawnSync(py[0], [...py.slice(1), '-c', 'import aiosqlite'], { encoding: 'utf8', timeout: 15000 });
  if (probe.status !== 0) {
    t.skip('本机无内核依赖（aiosqlite 缺失），跳过 run-acp.py 启动验证');
    return;
  }
  const r = spawnSync(py[0], [...py.slice(1), RUN_ACP, '--help'], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, 'run-acp.py --help 必须能跑通；stderr: ' + (r.stderr || '').slice(0, 300));
  assert.match(String(r.stdout || ''), /workspace|ACP/i);
});
