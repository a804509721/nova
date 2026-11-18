// 插件 SDK / 加载器：坏插件不能拖垮启动
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createPluginLoader } = require('../apps/shell/src/plugin-loader');
const sdk = require('../apps/shell/src/plugin-sdk');

function tmpRoots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-plug-'));
  const builtin = path.join(base, 'builtin');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(builtin, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
  return { base, builtin, dataDir, user: path.join(dataDir, 'plugins') };
}

function writePlugin(dir, name, code, manifest) {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'index.js'), code);
  if (manifest) fs.writeFileSync(path.join(d, 'plugin.json'), JSON.stringify(manifest));
  return d;
}

function mkLoader(roots, extra = {}) {
  const core = { config: { dataDir: roots.dataDir, pluginDirs: [roots.builtin] }, ...extra };
  return createPluginLoader(core);
}

test('用户目录的插件会被加载，init 返回值进 registry', () => {
  const r = tmpRoots();
  writePlugin(r.user, 'hello', `
    module.exports = { name:'hello', version:'1.2.3', desc:'打招呼',
      init(ctx){ return { hi: () => 'hi' }; },
      routes: [{ method:'GET', path:'/api/hello', handler: (req,res,kit)=>kit.json(res,200,{ok:true}) }] };
  `);
  const l = mkLoader(r);
  l.loadAll();
  assert.deepEqual(l.list().map(p => p.name), ['hello']);
  assert.equal(l.get('hello').hi(), 'hi');
  assert.equal(l.status().failures.length, 0);
  assert.equal(l.status().routes, 1);
});

test('语法错误的插件只留一条失败，其它插件照样加载', () => {
  const r = tmpRoots();
  writePlugin(r.user, 'aaa-good', `module.exports = { name:'aaa-good', init(){ return {}; } };`);
  writePlugin(r.user, 'bbb-broken', `module.exports = { name: 'bbb-broken', init() {`);  // 语法错
  writePlugin(r.user, 'ccc-good', `module.exports = { name:'ccc-good', init(){ return {}; } };`);
  const l = mkLoader(r);
  l.loadAll();                                   // 不抛
  const names = l.list().map(p => p.name).sort();
  assert.deepEqual(names, ['aaa-good', 'ccc-good']);
  const f = l.status().failures;
  assert.equal(f.length, 1);
  assert.equal(f[0].name, 'bbb-broken');
  assert.equal(f[0].stage, 'require');
});

test('清单不合法（routes 不是数组 / handler 不是函数）被 reject，不注册路由', () => {
  const r = tmpRoots();
  writePlugin(r.user, 'bad-routes', `module.exports = { name:'bad-routes', init(){return{};}, routes: { a: 1 } };`);
  writePlugin(r.user, 'bad-handler', `module.exports = { name:'bad-handler', init(){return{};}, routes: [{ path:'/x', handler:'nope' }] };`);
  const l = mkLoader(r);
  l.loadAll();
  assert.deepEqual(l.list(), []);
  const stages = l.status().failures.map(f => f.stage);
  assert.deepEqual(stages.sort(), ['validate', 'validate']);
  assert.equal(l.status().routes, 0);
});

test('init 抛错：该插件失败，进程不让崩，后续插件继续', () => {
  const r = tmpRoots();
  writePlugin(r.user, 'a-throws', `module.exports = { name:'a-throws', init(){ throw new Error('boom'); } };`);
  writePlugin(r.user, 'b-fine', `module.exports = { name:'b-fine', init(){ return {}; } };`);
  const l = mkLoader(r);
  l.loadAll();
  assert.deepEqual(l.list().map(p => p.name), ['b-fine']);
  assert.equal(l.status().failures[0].stage, 'init');
  assert.match(l.status().failures[0].error, /boom/);
});

test('异步 init：成功后才注册；reject 记失败但不产生 unhandledRejection', async () => {
  const r = tmpRoots();
  writePlugin(r.user, 'async-ok', `module.exports = { name:'async-ok', async init(){ return { v: 42 }; } };`);
  writePlugin(r.user, 'async-bad', `module.exports = { name:'async-bad', async init(){ throw new Error('async boom'); } };`);
  const l = mkLoader(r);
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  l.loadAll();
  await new Promise(res => setTimeout(res, 50));
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandled, 0);
  assert.equal(l.get('async-ok').v, 42);
  const f = l.status().failures.find(x => x.name === 'async-bad');
  assert.ok(f && /async boom/.test(f.error));
});

test('同名插件：用户目录覆盖仓内版本', () => {
  const r = tmpRoots();
  writePlugin(r.builtin, 'dup', `module.exports = { name:'dup', init(){ return { from:'builtin' }; } };`);
  writePlugin(r.user, 'dup', `module.exports = { name:'dup', init(){ return { from:'user' }; } };`);
  const l = mkLoader(r);
  l.loadAll();
  assert.equal(l.list().length, 1);
  assert.equal(l.get('dup').from, 'user');
  assert.equal(l.list()[0].kind, 'user');
});

test('plugin.json 与目录名不一致 → manifest 阶段失败', () => {
  const r = tmpRoots();
  const d = path.join(r.user, 'realname');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'index.js'), `module.exports = { init(){ return {}; } };`);
  fs.writeFileSync(path.join(d, 'plugin.json'), JSON.stringify({ name: 'othername' }));
  const l = mkLoader(r);
  l.loadAll();
  assert.deepEqual(l.list(), []);
  assert.equal(l.status().failures[0].stage, 'manifest');
});

test('依赖缺失的插件被跳过，其它插件正常', () => {
  const r = tmpRoots();
  writePlugin(r.user, 'needs-x', `module.exports = { name:'needs-x', depends:['x-missing'], init(){ return {}; } };`);
  writePlugin(r.user, 'solo', `module.exports = { name:'solo', init(){ return {}; } };`);
  const l = mkLoader(r);
  l.loadAll();
  assert.deepEqual(l.list().map(p => p.name), ['solo']);
});

test('scaffold 生成的插件能被真实加载并发路由', () => {
  const r = tmpRoots();
  const l = mkLoader(r);
  const out = l.scaffold('demo-ping');
  assert.ok(fs.existsSync(path.join(out.dir, 'index.js')));
  // 模板用 require('nova-plugin-sdk')，靠用户目录里的垫片解析——不应该需要改任何路径
  assert.match(fs.readFileSync(path.join(out.dir, 'index.js'), 'utf8'), /require\('nova-plugin-sdk'\)/);
  assert.ok(fs.existsSync(path.join(r.user, 'node_modules', 'nova-plugin-sdk', 'index.js')));
  l.loadAll();
  assert.deepEqual(l.list().map(p => p.name), ['demo-ping']);
  assert.equal(l.status().failures.length, 0);
});

test('scaffold 拒绝非法名字与重复创建', () => {
  const r = tmpRoots();
  const l = mkLoader(r);
  assert.throws(() => l.scaffold('../evil'), /name 不合法/);
  l.scaffold('once');
  assert.throws(() => l.scaffold('once'), /已存在/);
  l.scaffold('once', { overwrite: true });
});

test('classifyCrash 只认领插件目录下的栈', () => {
  const dirs = ['/a/plugins', '/b/data/plugins'];
  assert.equal(sdk.classifyCrash('Error: x\n    at /a/plugins/foo/index.js:1:1', dirs).name, 'foo');
  assert.equal(sdk.classifyCrash('Error: x\n    at /b/data/plugins/bar/index.js:9:2', dirs).name, 'bar');
  assert.equal(sdk.classifyCrash('Error: x\n    at /a/src/core.js:1:1', dirs), null);
  assert.equal(sdk.classifyCrash('Error: x\n    at /other/plugins/foo/index.js:1:1', dirs), null);
});

test('插件在定时器里抛异常：子进程仍然活着（真跑一次进程）', async () => {
  const r = tmpRoots();
  writePlugin(r.user, 'zz-later-boom', `
    module.exports = { name:'zz-later-boom', init(){
      setTimeout(() => { throw new Error('later boom'); }, 10);
      return {};
    } };
  `);
  const loaderPath = path.join(__dirname, '..', 'apps/shell/src/plugin-loader.js');
  const script = `
    const { createPluginLoader } = require(${JSON.stringify(loaderPath)});
    const core = { config: { dataDir: ${JSON.stringify(r.dataDir)}, pluginDirs: [${JSON.stringify(r.builtin)}] } };
    const l = createPluginLoader(core);
    l.loadAll();
    setTimeout(() => {
      const f = l.status().failures.filter(x => x.stage === 'runtime');
      console.log('ALIVE ' + JSON.stringify({ runtime: f.length, name: f[0] && f[0].name, loaded: l.list().length }));
    }, 120);
  `;
  const out = require('node:child_process').spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(out.status, 0, '进程应正常退出：' + out.stderr);
  const line = out.stdout.split('\n').find(l => l.startsWith('ALIVE '));
  assert.ok(line, '子进程应打印存活证据：' + out.stdout + out.stderr);
  const info = JSON.parse(line.slice(6));
  assert.equal(info.runtime, 1, '应记一条 runtime 失败');
  assert.equal(info.name, 'zz-later-boom');
  assert.equal(info.loaded, 1, '插件本身仍然注册着');
});

test('validateManifest 覆盖 name / depends / wsTypes', () => {
  assert.equal(sdk.validateManifest({ name: 'Bad Name' }).ok, false);
  assert.equal(sdk.validateManifest({ name: 'ok', depends: 'nope' }).ok, false);
  assert.equal(sdk.validateManifest({ name: 'ok', wsTypes: { a: 1 } }).ok, false);
  assert.equal(sdk.validateManifest({ name: 'ok', wsTypes: { a: () => {} } }).ok, true);
});
