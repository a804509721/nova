// #7 i18n：切到 en-US 主界面无中文残留；点一下能切回中文
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CHROME = process.env.CHROME_BIN || '/snap/bin/chromium';
const URL_ = process.env.NOVA_SHELL_URL || '';

function reachable(url) {
  if (!url) return false;
  const r = spawnSync(process.execPath, ['-e', `
    fetch(process.env.U + '/api/health').then(r => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1))
  `], { env: { ...process.env, U: url }, timeout: 5000 });
  return r.status === 0;
}

const SKIP = !fs.existsSync(CHROME) ? '没有 chromium' : (!reachable(URL_) ? '没有在跑的工作台（设 NOVA_SHELL_URL）' : false);

function measure(extra) {
  const r = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'scripts', 'ui-measure.js'),
    '--url', URL_, '--width', '1600', '--height', '1000', ...extra,
  ], { encoding: 'utf8', timeout: 120000 });
  try { return JSON.parse(r.stdout); } catch { assert.fail('ui-measure 没输出 JSON：' + r.stdout.slice(-500) + r.stderr.slice(-500)); }
}

test('en-US：侧栏 + 会话视图骨架里 0 处中文', { skip: SKIP }, () => {
  const m = measure(['--lang', 'en-US', '--assertLang', 'main']);
  assert.equal(m.langCheck.lang, 'en-US');
  assert.equal(m.langCheck.cjkCount, 0, '还有中文：' + m.langCheck.samples.join(' | '));
  assert.deepEqual(m.failures, []);
});

test('点一下语言按钮能切回中文（不是单向的）', { skip: SKIP }, () => {
  const m = measure(['--lang', 'en-US', '--assertLang', 'roundtrip']);
  assert.deepEqual(m.failures, []);
  assert.equal(m.roundtrip.lang, 'zh-CN');
  assert.ok(m.roundtrip.cjkInNav >= 14, '导航中文标签只有 ' + m.roundtrip.cjkInNav + ' 个');
});