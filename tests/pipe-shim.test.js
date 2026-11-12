'use strict';
// 管道垫片（evals/lib/pipe-shim.js）回归。
//
// 它存在的理由：受限环境禁止父子进程建管道，`spawnSync(..., {encoding})` 会返回
// `status: null` / 抛 EPERM。校验脚本只会打印「退出码 null」，看起来像被测代码坏了，
// 实际是子进程根本没跑起来。垫片把输出改走临时文件，形状保持不变。
//
// 这里用**文件重定向**读取子进程输出（而不是管道），所以本测试在任何环境都能跑。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SHIM = path.join(__dirname, '..', 'evals', 'lib', 'pipe-shim.js');

function scratch(tag) {
  const dir = path.join(os.tmpdir(), `nova-shimtest-${tag}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 在子进程里跑一段脚本，用文件 fd 收集输出（不建管道）。 */
function runChild(script, extraEnv = {}) {
  const dir = scratch('run');
  const scriptFile = path.join(dir, 'child.js');
  const outFile = path.join(dir, 'out.txt');
  const errFile = path.join(dir, 'err.txt');
  fs.writeFileSync(scriptFile, script, 'utf8');
  const outFd = fs.openSync(outFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  let r;
  try {
    r = spawnSync(process.execPath, ['--require', SHIM, scriptFile], {
      stdio: ['ignore', outFd, errFd],
      timeout: 60000,
      env: { ...process.env, ...extraEnv },
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const read = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
  const out = { status: r.status, stdout: read(outFile), stderr: read(errFile) };
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return out;
}

test('垫片能让子进程正常捕获 stdout（强制启用，模拟受限环境）', () => {
  const r = runChild(`
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, ['-e', 'process.stdout.write("hello-shim")'], { encoding: 'utf8' });
    process.stdout.write(JSON.stringify({ status: res.status, stdout: res.stdout }));
  `, { NOVA_PIPE_SHIM: '1' });
  assert.strictEqual(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.strictEqual(got.status, 0);
  assert.strictEqual(got.stdout, 'hello-shim');
});

test('垫片保留非零退出码（不能把失败洗成成功）', () => {
  const r = runChild(`
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, ['-e', 'process.exit(3)'], { encoding: 'utf8' });
    process.stdout.write(JSON.stringify({ status: res.status }));
  `, { NOVA_PIPE_SHIM: '1' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).status, 3);
});

test('垫片能捕获 stderr（校验脚本要靠它解释失败原因）', () => {
  const r = runChild(`
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(1)'], { encoding: 'utf8' });
    process.stdout.write(JSON.stringify({ status: res.status, stderr: res.stderr }));
  `, { NOVA_PIPE_SHIM: '1' });
  assert.strictEqual(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.strictEqual(got.status, 1);
  assert.match(got.stderr, /boom/);
});

test('不强制启用时，行为与原生一致（正常环境零变化）', () => {
  // 与上面同一段脚本，但不设 NOVA_PIPE_SHIM：本环境里原生实现会失败，
  // 正常环境里应该成功。两种都接受，只要求"不崩溃、返回结构化结果"。
  const r = runChild(`
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, ['-e', 'process.stdout.write("native")'], { encoding: 'utf8' });
    process.stdout.write(JSON.stringify({ status: res.status, stdout: res.stdout === undefined ? null : res.stdout }));
  `);
  assert.strictEqual(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.ok(got.status === 0 || got.status === null, '要么成功、要么明确返回 null，不能是别的');
});

test('stdio:inherit 的调用不被改写（交互输出要保持直通）', () => {
  const r = runChild(`
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, ['-e', '0'], { stdio: 'inherit' });
    process.stdout.write(JSON.stringify({ status: res.status, hasStdout: res.stdout === null || res.stdout === undefined }));
  `, { NOVA_PIPE_SHIM: '1' });
  assert.strictEqual(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.strictEqual(got.status, 0);
  assert.strictEqual(got.hasStdout, true, 'inherit 模式不该被塞进一个 buffer');
});