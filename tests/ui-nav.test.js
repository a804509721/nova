// #12 导航分组：真浏览器量尺寸（chromium + CDP），不是"看截图觉得差不多"
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const CHROME = process.env.CHROME_BIN || '/snap/bin/chromium';
const URL_ = process.env.NOVA_SHELL_URL || '';
const hasChrome = fs.existsSync(CHROME);

function reachable(url) {
  if (!url) return false;
  const r = spawnSync(process.execPath, ['-e', `
    // 401 也算"在跑"：服务活着，只是没带令牌
    fetch(process.env.U + '/api/health').then(r => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1))
  `], { env: { ...process.env, U: url }, timeout: 5000 });
  return r.status === 0;
}

const SKIP = !hasChrome ? '没有 chromium' : (!reachable(URL_) ? '没有在跑的工作台（设 NOVA_SHELL_URL）' : false);

test('1600×1000 一屏放下 ≥12 项、无横向溢出、13 个视图都能点开', { skip: SKIP }, () => {
  const r = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'scripts', 'ui-measure.js'),
    '--url', URL_, '--width', '1600', '--height', '1000', '--assert', 'nav',
    '--probeViews', 'Library,Memory,Skills,Mcp,Usage,Events,Runtime,Channels,Chat,Settings,Files,Tasks,Apps',
  ], { encoding: 'utf8', timeout: 120000 });

  let m;
  try { m = JSON.parse(r.stdout); } catch { assert.fail('ui-measure 没输出 JSON：' + r.stdout + r.stderr); }
  assert.equal(m.overflowX, 0, '横向溢出 ' + m.overflowX + 'px');
  assert.ok(m.count >= 12, '导航条目 ' + m.count + ' 个，要求 ≥12');
  assert.ok(m.groups.length >= 3, '分组只有 ' + m.groups.length + ' 个');
  // 分组是可折叠的：默认收起非当前组，把高度让给会话列表
  assert.ok(m.navState.collapsedBefore >= 1, '默认没有折叠任何分组，会把会话列表压扁');
  assert.ok(m.navState.rowsBefore >= 8, '折叠态会话列表只有 ' + m.navState.rowsBefore + ' 行可见');
  assert.ok(m.navState.expandedVisible >= 12, '全展开后只有 ' + m.navState.expandedVisible + ' 项进视口');
  assert.deepEqual(m.failures, []);
  assert.equal(m.probe.length, 13);
  for (const p of m.probe) {
    assert.ok(p.active && p.viewShown && p.textLen > 0, `${p.v} 点不开或内容为空：${JSON.stringify(p)}`);
  }
});