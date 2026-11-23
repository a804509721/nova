'use strict';
// 观测层回归：日志落盘 + 崩溃报告。
//
// 这里钉的不是"日志好不好看"，而是三件运维事实：
//   1. console 的每一条都必须能在盘上找到（否则崩了没有现场）
//   2. 单文件超限必须轮转（否则长期跑一定吃满盘）
//   3. 崩溃报告必须带堆栈和上下文，且数量有上限（否则崩溃循环写满盘）
//
// ⚠ 不在这里调用 crash-guard.install()：那会往测试进程本身装
// uncaughtException 钩子，等于把测试框架的失败吞掉。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLogger, dayKey } = require('../apps/shell/src/logger');
const crashGuard = require('../apps/shell/src/crash-guard');

const cleanups = [];
test.after(() => {
  for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});
function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `nova-obs-${tag}-`));
  cleanups.push(d);
  return d;
}

test('logger 把 console 输出落到按天命名的文件里', () => {
  const dir = tmpDir('log');
  const logger = createLogger({ logDir: dir });
  logger.info('第一行', { a: 1 });
  logger.warn('第二行');
  const file = path.join(dir, `nova-${dayKey(new Date())}.log`);
  const raw = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.strictEqual(raw.length, 2);
  const first = JSON.parse(raw[0]);
  assert.strictEqual(first.msg, '第一行');
  assert.strictEqual(first.a, 1);
  assert.strictEqual(JSON.parse(raw[1]).level, 'warn');
});

test('logger 超限轮转为 .1，且只留一代', () => {
  const dir = tmpDir('rot');
  const logger = createLogger({ logDir: dir, maxBytes: 300 });
  for (let i = 0; i < 20; i++) logger.info('x'.repeat(40) + i);
  const file = path.join(dir, `nova-${dayKey(new Date())}.log`);
  assert.ok(fs.existsSync(file + '.1'), '轮转文件应当存在');
  assert.ok(fs.statSync(file).size <= 300 + 200, '当前文件应当回到限内');
});

test('logger 写不进去时不抛（盘满/权限场景）', () => {
  const logger = createLogger({ logDir: path.join(os.tmpdir(), 'nova-nope', '\u0000bad') });
  assert.doesNotThrow(() => logger.error('这条应该被吞掉'));
});

test('崩溃报告带堆栈与上下文，且写进 crashes/', () => {
  const dataDir = tmpDir('crash');
  const guard = crashGuard.install({ config: { dataDir } });
  const err = new Error('boom-123');
  const { report, file } = guard.writeReport('uncaughtException', err, { origin: 'uncaughtException' });
  assert.ok(file && fs.existsSync(file));
  assert.strictEqual(report.message, 'boom-123');
  assert.match(report.stack, /boom-123/);
  assert.strictEqual(report.kind, 'uncaughtException');
  assert.ok(report.context, '必须带现场上下文');
  assert.ok(typeof report.context.uptimeSec === 'number');
});

test('崩溃报告数量有上限，不会写满盘', () => {
  const dataDir = tmpDir('prune');
  const guard = crashGuard.install({ config: { dataDir } });
  for (let i = 0; i < crashGuard.MAX_REPORTS + 5; i++) {
    guard.writeReport('uncaughtException', new Error('e' + i));
  }
  const dir = path.join(dataDir, 'crashes');
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('crash-'));
  assert.ok(files.length <= crashGuard.MAX_REPORTS + 1, `报告数 ${files.length} 应受上限约束`);
});

test('last-exit 可读可写：下次启动能回答"上次为什么退出"', () => {
  const dataDir = tmpDir('exit');
  const guard = crashGuard.install({ config: { dataDir } });
  guard.writeLastExit(1, 'crash-loop: uncaughtException: boom');
  const got = guard.readLastExit();
  assert.strictEqual(got.code, 1);
  assert.match(got.reason, /crash-loop/);
});
