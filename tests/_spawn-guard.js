'use strict';
/**
 * 环境探针：这个环境能不能用「管道」跟子进程通信？
 *
 * 为什么需要它：受限环境（沙箱、受限令牌、某些 CI 容器）会禁止父进程用管道抓子进程
 * 输出，`spawnSync(..., {encoding})` 直接抛 `EPERM`。此时这类测试不是"发现了 bug"，
 * 而是**根本跑不了**——让它红着，CI 会永远假红；而假红一旦成为常态，就没人再看 CI。
 *
 * 正确做法是显式跳过并说明原因（node:test 的 `skip` 会把原因打出来），
 * 这样"跳过"和"通过"在报告里是两件不同的事，不会被误读成"验过了"。
 *
 * 注意：只跳过，不放宽断言。能跑的环境里一条都不会少。
 */
const { spawnSync } = require('node:child_process');

let cached;
let probed = false;

/** @returns {string|null} 不能跑的原因；null 表示环境正常。 */
function pipeBlockedReason() {
  if (probed) return cached;
  probed = true;
  let r;
  try {
    r = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], {
      encoding: 'utf8', timeout: 30000,
    });
  } catch (e) {
    cached = null; // 探针本身抛了，当作环境正常，让测试自己去暴露问题
    return cached;
  }
  if (r.error && (r.error.code === 'EPERM' || r.error.code === 'EACCES' || r.error.code === 'UNKNOWN')) {
    cached = `当前环境禁止管道式子进程（${r.error.code}）：本测试需要 spawn 子进程并读取输出`;
    return cached;
  }
  if (!r.error && (r.stdout || '').trim() !== 'ok') {
    cached = '子进程输出无法经管道回传：本测试在此环境不可验证';
    return cached;
  }
  cached = null;
  return cached;
}

module.exports = { pipeBlockedReason };