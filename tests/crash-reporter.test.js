'use strict';
// G5-M1.5 崩溃上报判定逻辑回归：boot-seq 与退出记录比对。
// install() 会装进程级钩子（uncaughtException 等），在测试进程里无害：
// 钩子只落盘不退出，且 install 内部有 installed 幂等守卫。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { install } = require('../apps/shell/src/crash-guard');

function tmpData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nova-crashguard-'));
}

test('首次启动：无退出记录不算崩溃', () => {
  const dir = tmpData();
  const cg = install({ config: { dataDir: dir } });
  const r = cg.detectPreviousCrash();
  assert.equal(r.crashed, false);
  assert.equal(r.firstBoot, true);
});

test('上次干净退出（systemd SIGINT 停机）：不判崩溃', () => {
  const dir = tmpData();
  let cg = install({ config: { dataDir: dir } });
  cg.writeLastExit(0, 'signal SIGINT');
  cg = install({ config: { dataDir: dir } }); // seq+1，模拟下一次启动
  const r = cg.detectPreviousCrash();
  assert.equal(r.crashed, false, JSON.stringify(r));
});

test('SIGKILL 痕迹：退出记录早于上次启动标记 → 判崩溃', () => {
  const dir = tmpData();
  let cg = install({ config: { dataDir: dir } }); // seq=1
  cg.writeLastExit(0, 'normal'); // 干净退出，bootSeq=1
  // 判据是 boot-prev.at 与 last-exit.at 的先后（ISO 毫秒）。三次 install 挤在同一
  // 毫秒里比不出先后，这条会假红——`node --test` 因为框架开销凑巧跨了毫秒才过，
  // 而测试套件是逐文件直跑（scripts/lib/run-suites.js）。这里把退出记录往前拨 1s，
  // 显式构造「SIGKILL 没来得及写退出记录」的时间关系。
  const exitFile = path.join(dir, 'last-exit.json');
  const rec = JSON.parse(fs.readFileSync(exitFile, 'utf8'));
  rec.at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(exitFile, JSON.stringify(rec, null, 2), 'utf8');
  cg = install({ config: { dataDir: dir } }); // seq=2：这次运行将被 SIGKILL，留不下退出记录
  cg = install({ config: { dataDir: dir } }); // seq=3：bootPrev=marker2，退出记录早于它
  const r = cg.detectPreviousCrash();
  assert.equal(r.crashed, true);
  assert.equal(r.kind, 'killed-or-power-loss');
});

test('crash-loop 退出（code=1）：判异常', () => {
  const dir = tmpData();
  let cg = install({ config: { dataDir: dir } }); // seq=1
  cg.writeLastExit(1, 'crash-loop: uncaughtException');
  cg = install({ config: { dataDir: dir } }); // seq=2
  const r = cg.detectPreviousCrash();
  assert.equal(r.crashed, true);
});

test('第二次启动且中间无退出记录：判崩溃（首次运行被强杀）', () => {
  const dir = tmpData();
  install({ config: { dataDir: dir } }); // boot1
  install({ config: { dataDir: dir } }); // boot2：boot1 被 SIGKILL，无退出记录
  const r = install({ config: { dataDir: dir } }).detectPreviousCrash();
  assert.equal(r.crashed, true, JSON.stringify(r));
});

test('服务器实景复刻：功能上线前最后一次干净退出 → 首次 SIGKILL 也能判出', () => {
  // 旧版本写的退出记录没有 bootSeq 字段；新版本首次启动后 bootPrev 即生效
  const dir = tmpData();
  fs.writeFileSync(
    path.join(dir, 'last-exit.json'),
    JSON.stringify({ at: '2026-12-01T03:15:51.541Z', code: 0, reason: 'signal SIGINT', pid: 2688067, uptimeSec: 1950, crashCount: 0 }),
  );
  install({ config: { dataDir: dir } }); // boot1：bootPrev 不存在 → 不误报（与服务器实测一致）
  const cg = install({ config: { dataDir: dir } }); // boot2：bootPrev=boot1，退出记录早于它
  const r = cg.detectPreviousCrash();
  assert.equal(r.crashed, true);
  assert.equal(r.kind, 'killed-or-power-loss');
});

test('writeLastExit 带 bootSeq，能被下一次启动比对', () => {
  const dir = tmpData();
  let cg = install({ config: { dataDir: dir } });
  cg.writeLastExit(0, 'normal');
  const exit = JSON.parse(fs.readFileSync(path.join(dir, 'last-exit.json'), 'utf8'));
  assert.equal(exit.bootSeq, 1);
});
