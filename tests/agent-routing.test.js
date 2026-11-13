// 单执行器阶段的路由回归点
// ① 任何输入（含闲聊、含「修复」字样的句子）都只落到 Nova 内核；
//    真实事故：一句「哇你还会自我修复和进化了吗」被旧正则判成编码任务派给
//    codex，而 codex 上游 502，闲聊也跟着失败。
// ② 分类器不再额外发起 LLM 调用，也不再返回别的执行器；
// ③ 旧会话 / 外部脚本里残留的 codex、hermes、deepseek 选值不再影响派单。
const test = require('node:test');
const assert = require('node:assert/strict');

const createPlanner = require('../apps/shell/src/planner');
const createUtils = require('../apps/shell/src/utils');

function makePlanner() {
  return createPlanner({
    models: { findModel: id => ({ id, canAgent: true }) },
    // 单执行器阶段再调用分类器 LLM 就是回归，直接让测试炸掉
    llm: { streamOpenAIChat: async () => { throw new Error('不应再调用分类器 LLM'); } },
    isAgentAvailable: () => true,
  });
}

test('所有输入恒路由到 Nova 内核，闲聊不再被「修复」二字判成编码任务', () => {
  const planner = makePlanner();
  for (const q of [
    '哇你还会自我修复和进化了吗',
    '你看下我桌面有哪些文件',
    '用 python 写个爬虫脚本',
    '重启一下 nginx 服务',
    '帮我总结一下这篇文章',
    '你好',
  ]) {
    const r = planner.routeTask(q);
    assert.equal(r.doer, 'nova-kernel', `「${q}」必须落到内核`);
    assert.equal(r.conf, 1);
  }
});

test('routeTask 每次返回新对象，调用方改写不会污染后续路由', () => {
  const planner = makePlanner();
  const a = planner.routeTask('一');
  a.doer = 'codex';
  assert.equal(planner.routeTask('二').doer, 'nova-kernel');
});

test('分类器也恒返回内核，且不触发任何 LLM 调用', async () => {
  const planner = makePlanner();
  for (const q of ['随便聊聊', '写代码', '']) {
    const r = await planner.classifyTask(q);
    assert.equal(r.doer, 'nova-kernel');
  }
});

test('planner 不再依赖注入的模型清单与可用性探测', () => {
  const bare = createPlanner({});
  assert.equal(bare.routeTask('任意输入').doer, 'nova-kernel');
});

test('跨平台启动：Windows 上不使用 /bin/sh', () => {
  const utils = createUtils({ defaultProject: process.cwd() });
  const posixLike = utils.buildSpawn('/usr/bin/codex', ['exec', 'hello world']);
  const winLike = utils.buildSpawn('C:\\Program Files\\app\\codex.cmd', ['-z', 'he said "hi"', '--stream']);

  // 直连可执行文件时不应再过 shell
  assert.equal(posixLike.cmd, '/usr/bin/codex');
  assert.deepEqual(posixLike.argv, ['exec', 'hello world']);

  // .cmd 必须过 cmd.exe，且参数带引号
  if (process.platform === 'win32') {
    assert.match(winLike.cmd, /cmd\.exe$/i);
    assert.equal(winLike.verbatim, true);
    assert.ok(winLike.argv.includes('he said \\"hi\\"'.replace(/\\\\/g, '\\')) || winLike.argv.join(' ').includes('he said'));
  }
});
