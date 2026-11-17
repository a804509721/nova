'use strict';
// 网页令牌必须跨重启稳定（否则「回复要刷新才看到」会一直复发）。
//
// 真实故障（2026-11-17）：工作台重启后，已打开的页面安静了——回复不出、日志不动，
// 手动刷新一次才恢复。原因不是 WS 坏了，是令牌变了：
//   - 令牌随首页注入（window.NOVA_TOKEN），页面加载那一刻就定死了；
//   - 服务端旧实现每次启动 cryptoRandom(32)，重启即换；
//   - 旧页面拿旧令牌重连，服务端一律 401，重连循环永远失败，界面上一个字都不说。
// 现在令牌落在 data/.auth-token（0600），重启后旧页面能继续用。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONFIG = require.resolve('../apps/shell/src/config');

/** 在一个干净的 module 缓存里按指定 dataDir / env 取一次 authToken（模拟一次进程启动）。 */
function loadToken({ dataDir, env = {} }) {
  const savedEnv = { ...process.env };
  Object.assign(process.env, { NOVA_DATA_DIR: dataDir }, env);
  try {
    delete require.cache[CONFIG];
    // 顺带清掉它依赖的模块，避免缓存的 config 影响下一次
    for (const k of Object.keys(require.cache)) {
      if (k.includes(`${path.sep}apps${path.sep}shell${path.sep}src${path.sep}`)) delete require.cache[k];
    }
    return require(CONFIG).authToken;
  } finally {
    process.env = savedEnv;
  }
}

const cleanups = [];
test.after(() => {
  for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

function dir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-token-'));
  cleanups.push(d);
  return d;
}

test('同一 data 目录，多次「启动」拿到同一个令牌', () => {
  const dataDir = dir();
  const a = loadToken({ dataDir });
  const b = loadToken({ dataDir });
  const c = loadToken({ dataDir });
  assert.strictEqual(a, b, '重启后令牌必须不变，否则旧页面永远连不上');
  assert.strictEqual(b, c);
  assert.ok(a.length >= 32, '令牌要够长');
});

test('令牌落盘且权限是 0600（本机私有）', () => {
  const dataDir = dir();
  const token = loadToken({ dataDir });
  const file = path.join(dataDir, '.auth-token');
  assert.ok(fs.existsSync(file), '应该写 data/.auth-token');
  assert.strictEqual(fs.readFileSync(file, 'utf8').trim(), token);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(file).mode & 0o777;
    assert.strictEqual(mode, 0o600, `权限应为 0600，实际 ${mode.toString(8)}`);
  }
});

test('不同 data 目录互不影响', () => {
  const a = loadToken({ dataDir: dir() });
  const b = loadToken({ dataDir: dir() });
  assert.notStrictEqual(a, b);
});

test('NOVA_TOKEN 仍然优先（部署方显式指定时不被文件覆盖）', () => {
  const dataDir = dir();
  loadToken({ dataDir }); // 先落一份文件
  const explicit = 'explicit-token-from-env-0123456789';
  assert.strictEqual(loadToken({ dataDir, env: { NOVA_TOKEN: explicit } }), explicit);
});

test('文件内容坏了会重新生成，而不是把坏值注入页面', () => {
  const dataDir = dir();
  fs.writeFileSync(path.join(dataDir, '.auth-token'), 'short\n');
  const token = loadToken({ dataDir });
  assert.ok(token.length >= 32, '短/坏令牌不能用，必须重新生成');
  assert.strictEqual(fs.readFileSync(path.join(dataDir, '.auth-token'), 'utf8').trim(), token);
});