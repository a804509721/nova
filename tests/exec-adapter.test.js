'use strict';
// 执行器启动辅助层回归：二进制定位、可用性探测、spawn 报错翻译。
//
// 靶心是「看起来跑通、其实从未跑起来」的故障形态：
//   1. 探测用 spawn 试跑，在受限环境里被拒 → 会把装了的执行器误判成没装；
//   2. 直接把 "spawn EPERM" 甩到界面 → 用户看不懂，也不知道下一步做什么。
// hermes / codex / dsh 的参数构造与事件解析已随执行器一并删除，不再有此处的回归。
const test = require('node:test');
const assert = require('node:assert');
const {
  isShim, winQuote, resolveBin, probeBin, explainSpawnError,
} = require('../apps/shell/src/agents/spawn-error');

/* ---------------- 平台小工具 ---------------- */

test('isShim 只认 .cmd/.bat', () => {
  assert.strictEqual(isShim('C:\\npm\\some-tool.cmd'), true);
  assert.strictEqual(isShim('some-tool.bat'), true);
  assert.strictEqual(isShim('some-tool.exe'), false);
  assert.strictEqual(isShim(''), false);
});

test('winQuote 只在真的需要时加引号', () => {
  assert.strictEqual(winQuote('simple'), 'simple');
  assert.strictEqual(winQuote(''), '""');
  assert.strictEqual(winQuote('has space'), '"has space"');
  assert.strictEqual(winQuote('a&b'), '"a&b"');
  assert.strictEqual(winQuote('say "hi"'), '"say ""hi"""');
});

test('resolveBin 解析不到就原样返回（不抛）', () => {
  assert.strictEqual(resolveBin('definitely-not-a-real-binary-xyz'), 'definitely-not-a-real-binary-xyz');
});

/* ---------------- 可用性探测（probeBin）----------------
 * 起因：没装的执行器被点起来才报错，用户一点发送就收获一屏「spawn EPERM」。
 * 探测必须是纯 fs 的（不起子进程），这样在连 spawn 都被拒的环境里也能诚实回答。 */

test('probeBin：PATH 里存在的可执行文件 → true；不存在 → false', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-probe-'));
  const IS_WIN = process.platform === 'win32';
  const name = 'nova-probe-fake';
  fs.writeFileSync(path.join(dir, name + (IS_WIN ? '.exe' : '')), IS_WIN ? 'MZ' : '#!/bin/sh\n');
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = IS_WIN ? (dir + ';' + oldPath) : (dir + ':' + oldPath);
    assert.strictEqual(probeBin(name), true, '刚放进 PATH 的假二进制必须能找到');
    assert.strictEqual(probeBin('definitely-not-a-real-binary-xyz'), false);
    assert.strictEqual(probeBin(''), false);
  } finally {
    process.env.PATH = oldPath;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('probeBin：显式路径存在 → true；不存在时按 basename 退回 PATH 找（与 resolveBin 同语义）', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-probe2-'));
  const IS_WIN = process.platform === 'win32';
  const name = 'nova-probe-fake2';
  const file = path.join(dir, name + (IS_WIN ? '.exe' : ''));
  fs.writeFileSync(file, IS_WIN ? 'MZ' : '#!/bin/sh\n');
  const oldPath = process.env.PATH;
  try {
    assert.strictEqual(probeBin(file), true, '绝对路径直指文件必须 true');
    process.env.PATH = IS_WIN ? (dir + ';' + oldPath) : (dir + ':' + oldPath);
    // 配置里写着其它平台的默认绝对路径（如 ~/.npm-global/bin/xxx）→ 退回 PATH 找同名
    const bogus = path.join(IS_WIN ? 'C:\\' : '/', 'definitely-missing-dir', name);
    assert.strictEqual(probeBin(bogus), true, '显式路径缺失时应退回 PATH 按 basename 探测');
  } finally {
    process.env.PATH = oldPath;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

/* ---------------- 报错翻译（explainSpawnError）----------------
 * 「spawn EPERM」是天书；每种错误码都要给出用户能执行的下一步。 */

test('explainSpawnError：ENOENT → 说清"没找到"+ 去哪配置', () => {
  const s = explainSpawnError('nova-acp', Object.assign(new Error('spawn nova-acp ENOENT'), { code: 'ENOENT' }));
  assert.match(s, /nova-acp/);
  assert.match(s, /没有找到|ENOENT/);
  assert.match(s, /设置|安装/);
});

test('explainSpawnError：EPERM/EACCES → 说清"被拒"+ 给替代出路', () => {
  for (const code of ['EPERM', 'EACCES']) {
    const s = explainSpawnError('nova-acp', Object.assign(new Error('spawn ' + code), { code }));
    assert.match(s, /nova-acp/);
    assert.match(s, /拒绝/);
    assert.match(s, /nova-kernel|其它/);
  }
});

test('explainSpawnError：未知错误保留原始信息，不吞', () => {
  const s = explainSpawnError('nova-acp', Object.assign(new Error('weird failure'), { code: 'EWEIRD' }));
  assert.match(s, /weird failure/);
});
