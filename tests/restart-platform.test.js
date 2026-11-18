'use strict';
// 自重启平台分流回归（2026-11-17 线上事故）：
// 旧实现无条件 spawn('cmd', ['/c', respawn.bat])，Linux 服务器上 cmd 不存在 →
// ENOENT → 未捕获 error 事件干崩主进程 → systemd 3s 拉起 →
// 用户看到「跑着跑着没动突然断开连接，马上又好了」。
// 这里用静态源码断言钉死平台分流与 error 兜底，防止回退。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'http-routes.js'), 'utf8');

// 只取重启分支那一段，避免别处的 spawn 干扰断言
const start = src.indexOf("urlPath === '/api/shell/restart'");
const end = src.indexOf('// ===== TTS', start);
// 剥掉行注释，否则注释里的 spawn('cmd') 会被误判成真实调用
const block = src.slice(start, end > start ? end : start + 6000)
  .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');

test('重启分支按平台分流，不再无条件 spawn cmd', () => {
  assert.ok(block.includes("process.platform === 'win32'"), '必须有 win32 分支');
  assert.ok(block.includes('process.env.INVOCATION_ID'), '必须识别 systemd 环境');
  assert.ok(block.includes("via: 'systemd'"), '必须返回 systemd 拉起方式');
  // spawn cmd 必须收在 win32 分支里，不能在分支外无条件执行
  const cmdPos = block.indexOf("spawn('cmd'");
  const winPos = block.indexOf("process.platform === 'win32'");
  const invPos = block.indexOf('process.env.INVOCATION_ID');
  assert.ok(cmdPos > winPos, 'spawn cmd 必须在 win32 分支之后');
  assert.ok(cmdPos < invPos, 'spawn cmd 必须早于 systemd 分支（即被 win32 分支包住）');
});

test('systemd 分支靠进程非 0 退出让服务拉起，不生成 bat', () => {
  const invPos = block.indexOf('process.env.INVOCATION_ID');
  const systemdTail = block.slice(invPos);
  assert.match(systemdTail, /process\.exit\(1\)/, 'systemd 下应以非 0 退出触发 Restart=on-failure');
  assert.ok(!/respawn\.bat[\s\S]*process\.exit\(1\)/.test(systemdTail), 'systemd 分支不该再写 bat');
});

test('detached spawn 全部挂 error handler，杜绝 ENOENT 崩壳', () => {
  // 每一处 spawn(...) 之后都应绑定 child.on('error')
  const spawnRe = /spawn\(/g;
  let m, count = 0;
  while ((m = spawnRe.exec(block))) count++;
  const handlerCount = (block.match(/child\.on\('error'/g) || []).length;
  assert.ok(count >= 2, '至少有 win32 交接与 Linux detached 两处 spawn');
  assert.ok(handlerCount >= count, '每处 spawn 都要有 error handler（' + handlerCount + '>=' + count + '）');
});

test('不再对前端谎报固定「2 秒后拉起」', () => {
  assert.ok(!/交接进程 2 秒后拉起/.test(block), 'Linux systemd 下不是固定 2 秒，别写死文案');
});
