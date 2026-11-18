'use strict';
// 两份执行器实现的对等性守卫。
//
// `apps/shell/src/agents/spawn-error.js`（控制中心用）与
// `apps/shell/agent-node/lib/streams.js`（远程节点用）是**故意重复**的两份：
// agent-node 的设计前提是"整个文件夹拷到别的机器上跑"，不能 require 主仓路径。
// 但重复的代价是两边会走偏——远程节点和本机执行器跑出两种行为，用户很难发现。
//
// 这个测试同时加载两份实现，逐函数对比输出。**任一侧改动没同步，这里就红。**
//
// 注：hermes / codex / dsh 执行器已从控制中心删除（远程节点端仍自带这些能力），
// 因此 parseHermesEvent / splitLines / buildHermesArgv / buildCodexArgv 的比对项
// 随之移除；剩下的 isShim / winQuote / resolveBin / explainSpawnError 两边都仍然保留，
// 必须继续逐字一致。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const centre = require('../apps/shell/src/agents/spawn-error');
const nodeSide = require('../apps/shell/agent-node/lib/streams');

test('isShim / winQuote 两份实现完全一致', () => {
  for (const s of ['', 'a', 'a b', 'a&b', 'say "hi"', 'C:\\x\\y.cmd', 'y.bat', 'z.exe']) {
    assert.strictEqual(nodeSide.isShim(s), centre.isShim(s), 'isShim: ' + s);
    assert.strictEqual(nodeSide.winQuote(s), centre.winQuote(s), 'winQuote: ' + s);
  }
});

test('resolveBin 对不存在的名字两边都不抛、返回原值', () => {
  const bogus = 'definitely-not-a-real-binary-xyz';
  assert.strictEqual(nodeSide.resolveBin(bogus), centre.resolveBin(bogus));
});

test('explainSpawnError 两份实现完全一致', () => {
  const cases = [
    ['codex', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })],
    ['hermes', Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })],
    ['openclaw', Object.assign(new Error('nope'), { code: 'EACCES' })],
    ['codex', new Error('weird')],
    ['codex', null],
  ];
  for (const [name, err] of cases) {
    assert.strictEqual(nodeSide.explainSpawnError(name, err), centre.explainSpawnError(name, err),
      '不一致的输入: ' + name + ' / ' + ((err && err.code) || err));
  }
});

/* ---------------- 源码级守卫 ---------------- */

test('agent-node 里不许再出现 spawn(\'/bin/sh\'', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'agent-node', 'server.js'), 'utf8');
  const code = src.split('\n')
    .filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
  assert.ok(!code.includes("spawn('/bin/sh'"), '远程节点又不经 argv 起进程了');
  assert.ok(!/hermes[^\n]*-z [^\n]*--stream/.test(code), '`-z` 没有 --stream 选项，别写回去');
});

test('agent-node 会发结构化 tool_call（否则远程任务没有工具卡）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'agent-node', 'server.js'), 'utf8');
  assert.match(src, /type:\s*'tool_call'/);
  assert.match(src, /onToolCall/);
});

test('控制中心的 node-service 认识 tool_call 消息', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'node-service.js'), 'utf8');
  assert.match(src, /msg\.type === 'tool_call'/);
  assert.match(src, /function handleToolCall/);
});
