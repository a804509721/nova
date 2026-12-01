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

test('SIGKILL 痕迹：退出记录 bootSeq 落后两次 → 判崩溃', () => {
  const dir = tmpData();
  let cg = install({ config: { dataDir: dir } }); // seq=1
  cg.writeLastExit(0, 'normal'); // 干净退出，bootSeq=1
  cg = install({ config: { dataDir: dir } }); // seq=2：这次运行将被 SIGKILL，留不下退出记录
  cg = install({ config: { dataDir: dir } }); // seq=3：bootSeq=1 的退出记录落后两次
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

test('连续多次 install（无退出记录）不误报', () => {
  const dir = tmpData();
  let cg = install({ config: { dataDir: dir } });
  cg = install({ config: { dataDir: dir } });
  cg = install({ config: { dataDir: dir } });
  const r = cg.detectPreviousCrash();
  assert.equal(r.crashed, false);
});

test('writeLastExit 带 bootSeq，能被下一次启动比对', () => {
  const dir = tmpData();
  let cg = install({ config: { dataDir: dir } });
  cg.writeLastExit(0, 'normal');
  const exit = JSON.parse(fs.readFileSync(path.join(dir, 'last-exit.json'), 'utf8'));
  assert.equal(exit.bootSeq, 1);
});
