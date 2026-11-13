'use strict';
// probeBin 的"命令不存在"判定。
//
// 真实事故：日志里 codex 被标成「可用」，实际本机没装 ——
//   [nova] 执行器 codex: 可用 'codex.cmd' 不是内部或外部命令…
// 根因是 probeBin 原本的宽容逻辑「退出码非 0 但只要有输出就算存在」
// （本意是照顾那些用非 0 退出码表示"参数不认识"的 CLI）。
// Windows cmd 找不到命令时恰好是「退出码 1 + stderr 一句人话」，于是被当成可用。
//
// 这里钉两件事：
//   1. 找不到的命令必须判不可用（不是"有输出就算在"）
//   2. 宽容逻辑本身不能丢：非 0 退出码但有真实输出，仍算存在
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const createUtils = require('../apps/shell/src/utils');

const IS_WIN = process.platform === 'win32';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-probe-'));
const utils = createUtils({ defaultProject: tmpRoot });

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

test('不存在的命令 → ok:false，原因说人话', async () => {
  // 名字必须"全世界都没有"，否则会真的探测到宿主机上的同名程序
  const r = await utils.probeBin('nova-definitely-missing-bin-xyz');
  assert.strictEqual(r.ok, false, '不存在必须判不可用，实际: ' + JSON.stringify(r));
  assert.match(r.reason || '', /未安装|不在 PATH/, '原因要能直接给人看');
});

test('真实存在的命令 → ok:true 且带版本行', async () => {
  const r = await utils.probeBin(process.execPath); // 当前 node
  assert.strictEqual(r.ok, true, '实际: ' + JSON.stringify(r));
  assert.ok((r.version || '').length > 0, '应带一行版本/握手输出');
});

test('非 0 退出码但真有输出 → 仍判可用（宽容逻辑不能丢）', async () => {
  // 造一个"参数不认识"的 CLI：echo 用法到 stdout，退出码 2
  const name = 'nova-fake-cli-usage';
  const file = path.join(tmpRoot, IS_WIN ? name + '.cmd' : name + '.sh');
  fs.writeFileSync(file, IS_WIN
    ? '@echo off\r\necho usage: fake-cli [options]\r\nexit /b 2\r\n'
    : '#!/bin/sh\necho "usage: fake-cli [options]"\nexit 2\n');
  if (!IS_WIN) fs.chmodSync(file, 0o755);
  const r = await utils.probeBin(file, ['--version']);
  assert.strictEqual(r.ok, true, '有输出就该算存在，实际: ' + JSON.stringify(r));
  assert.match(r.version || '', /usage/);
});
