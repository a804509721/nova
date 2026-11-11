'use strict';
/**
 * 管道垫片：只在"管道不可用"的环境里生效。
 *
 * 背景：`spawnSync(cmd, args, {encoding})` 内部用管道抓子进程输出。受限环境
 * （沙箱、受限令牌、部分 CI 容器）会拒绝为子进程创建管道，直接抛 EPERM 或
 * 返回 `status: null`。表现极具误导性：校验脚本会打印「退出码 null」，
 * 看起来像"被测代码坏了"，实际是**根本没跑起来**。
 *
 * 做法：写入进程时这种环境被探测出来，就把 stdout/stderr 改指到临时文件
 * （写文件不受限制），调用方拿到的仍是同样的 `{status, stdout, stderr}` 形状。
 *
 * 三条纪律：
 *   1. 探测通过时**完全不动**原生实现——正常环境零行为变化；
 *   2. 只覆盖 `spawnSync` / `execSync` 的常见调用形状，其他原样透传；
 *   3. 临时目录用 os.makedirs（Windows 上 mkdtemp 按 0o700 建目录，受限令牌下进不去）。
 *
 * 由 `evals/run.js` 通过 NODE_OPTIONS=--require 注入，作用于校验脚本及其子进程。
 * 手动强制启用（用于测试）：NOVA_PIPE_SHIM=1。
 */
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function pipesWork() {
  try {
    const r = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], {
      encoding: 'utf8', timeout: 20000,
    });
    return !r.error && (r.stdout || '').trim() === 'ok';
  } catch {
    return false;
  }
}

const FORCED = process.env.NOVA_PIPE_SHIM === '1';
const ACTIVE = FORCED || !pipesWork();

if (ACTIVE) {
  const realSpawnSync = cp.spawnSync;
  const realExecSync = cp.execSync;
  let seq = 0;

  function scratchDir() {
    const dir = path.join(os.tmpdir(), `nova-pipe-shim-${process.pid}-${++seq}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function readAndDrop(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
  }

  function normalize(args) {
    if (args === undefined || args === null) return [];
    return Array.isArray(args) ? args : [args];
  }

  /** 用文件 fd 起进程，返回与 spawnSync 同形状的结果。
   *
   * 注意：必须**自己 openSync 拿到 fd 再传数字**。stdio 传文件路径字符串时，
   * Node 不会预先创建文件——子进程写 stderr 那一刻若文件不存在，什么都不会留下
   * （实测：status 传得回来，stderr 却是空文件不存在）。fd 是显式建好的，稳。
   */
  function spawnToFiles(file, args, options) {
    const opts = Object.assign({}, options);
    const wantEncoding = typeof opts.encoding === 'string';
    const dir = scratchDir();
    const outFile = path.join(dir, 'out.txt');
    const errFile = path.join(dir, 'err.txt');
    let outFd, errFd;
    let r;
    try {
      outFd = fs.openSync(outFile, 'w');
      errFd = fs.openSync(errFile, 'w');
      opts.stdio = ['ignore', outFd, errFd];
      delete opts.encoding;
      delete opts.maxBuffer;
      r = realSpawnSync(file, args, opts);
    } finally {
      if (outFd !== undefined) { try { fs.closeSync(outFd); } catch {} }
      if (errFd !== undefined) { try { fs.closeSync(errFd); } catch {} }
    }
    const stdout = readAndDrop(outFile);
    const stderr = readAndDrop(errFile);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    const status = r && typeof r.status === 'number' ? r.status : (r && r.error ? null : 0);
    const res = {
      status,
      signal: (r && r.signal) || null,
      error: (r && r.error) || undefined,
      output: [null, wantEncoding ? stdout : Buffer.from(stdout), wantEncoding ? stderr : Buffer.from(stderr)],
      pid: r && r.pid,
    };
    if (wantEncoding) {
      res.stdout = stdout;
      res.stderr = stderr;
    } else {
      res.stdout = Buffer.from(stdout);
      res.stderr = Buffer.from(stderr);
    }
    return res;
  }

  cp.spawnSync = function patchedSpawnSync(command, args, options) {
    // 只接管"要读输出"的调用；stdio:'inherit'/'ignore' 的调用原样走原生
    const stdio = options && options.stdio;
    const wantsOutput = (options && options.encoding) || stdio === undefined || stdio === 'pipe';
    if (!wantsOutput) return realSpawnSync(command, args, options);
    // command 为字符串且无 args 时（shell 形式），交给 execSync 分支处理
    if (typeof command === 'string' && (args === undefined || args === null)) {
      try {
        const out = realExecSync(command, Object.assign({}, options, { stdio: 'pipe' }));
        return { status: 0, stdout: out, stderr: '', output: [null, out, ''], pid: 0 };
      } catch (e) {
        return {
          status: typeof e.status === 'number' ? e.status : null,
          stdout: e.stdout || '',
          stderr: e.stderr || String(e.message || ''),
          output: [null, e.stdout, e.stderr],
          error: e,
          pid: 0,
        };
      }
    }
    return spawnToFiles(command, normalize(args), options);
  };

  cp.execSync = function patchedExecSync(command, options) {
    const opts = Object.assign({}, options);
    const wantEncoding = typeof opts.encoding === 'string';
    const dir = scratchDir();
    const outFile = path.join(dir, 'out.txt');
    const errFile = path.join(dir, 'err.txt');
    let outFd, errFd;
    let status = 0;
    let error = null;
    try {
      outFd = fs.openSync(outFile, 'w');
      errFd = fs.openSync(errFile, 'w');
      opts.stdio = ['ignore', outFd, errFd];
      delete opts.encoding;
      delete opts.maxBuffer;
      realExecSync(command, opts);
    } catch (e) {
      status = typeof e.status === 'number' ? e.status : null;
      error = e;
    } finally {
      if (outFd !== undefined) { try { fs.closeSync(outFd); } catch {} }
      if (errFd !== undefined) { try { fs.closeSync(errFd); } catch {} }
    }
    const stdout = readAndDrop(outFile);
    const stderr = readAndDrop(errFile);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    if (status !== 0) {
      const e = error || new Error('Command failed: ' + command);
      e.status = status;
      e.stdout = wantEncoding ? stdout : Buffer.from(stdout);
      e.stderr = wantEncoding ? stderr : Buffer.from(stderr);
      throw e;
    }
    return wantEncoding ? stdout : Buffer.from(stdout);
  };
}

module.exports = { ACTIVE };