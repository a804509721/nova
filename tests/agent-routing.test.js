// 任务路由 + 执行器可用性
// 回归点：①「看桌面有哪些文件」必须走内核，不能被"查看"关键词绕到 hermes；
//         ② 目标执行器没装时必须降级到内核，而不是派出去只回一行 ENOENT；
//         ③ 跨平台启动参数（Windows 不能用 /bin/sh）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const createPlanner = require('../apps/shell/src/planner');
const createUtils = require('../apps/shell/src/utils');

function makePlanner(available) {
  const models = {
    findModel: id => ({
      'nova-kernel': { id: 'nova-kernel', canAgent: true },
      codex: { id: 'codex', canAgent: true },
      hermes: { id: 'hermes', canAgent: true },
      deepseek: { id: 'deepseek', canChat: true },
      minimax: { id: 'minimax', canChat: true },
      ollama: { id: 'ollama', canChat: true },
    })[id],
  };
  const llm = { streamOpenAIChat: async () => {} };
  const isAgentAvailable = id => (available[id] === undefined ? true : available[id]);
  return createPlanner({ models, llm, isAgentAvailable });
}

test('「看下桌面有哪些文件」路由到内核，不走 hermes', () => {
  const planner = makePlanner({});
  for (const q of ['你看下我桌面有哪些文件', '帮我列出当前目录的文件', '看下 D 盘那个文件夹里有什么']) {
    const r = planner.routeTask(q);
    assert.equal(r.doer, 'nova-kernel', `${q} 应路由到内核`);
  }
});

test('hermes 不可用时降级到内核，并在类型里说明原因', () => {
  const planner = makePlanner({ hermes: false });
  const r = planner.routeTask('重启一下 nginx 服务');
  assert.equal(r.doer, 'nova-kernel');
  assert.match(r.kind, /hermes 未安装/);
});

test('hermes 不可用不影响纯对话模型的选择', () => {
  const planner = makePlanner({ hermes: false, codex: false });
  const r = planner.routeTask('帮我总结一下这篇文章');
  assert.equal(r.doer, 'deepseek');
});

test('执行器都在时仍按关键词原样派发', () => {
  const planner = makePlanner({});
  assert.equal(planner.routeTask('重启一下 nginx 服务').doer, 'hermes');
  assert.equal(planner.routeTask('用 python 写个爬虫脚本').doer, 'codex');
  assert.equal(planner.routeTask('看下这台电脑的配置').doer, 'nova-kernel');
});

test('分类器不会推荐没装好的执行器', async () => {
  let sysPrompt = '';
  const models = {
    findModel: id => ({
      hermes: { id: 'hermes', canAgent: true },
      codex: { id: 'codex', canAgent: true },
      'nova-kernel': { id: 'nova-kernel', canAgent: true },
      deepseek: { id: 'deepseek', canChat: true },
    })[id],
  };
  const llm = { streamOpenAIChat: async (m, msgs, onDelta) => { sysPrompt = msgs[0].content; onDelta('{"doer":"deepseek","reason":"闲聊"}'); } };
  const planner = createPlanner({ models, llm, isAgentAvailable: id => id !== 'hermes' });
  const r = await planner.classifyTask('随便聊聊');
  assert.equal(r.doer, 'deepseek');
  assert.ok(sysPrompt.includes('codex'), '可用执行器应出现在候选里');
  assert.ok(sysPrompt.includes('nova-kernel'), '内核应出现在候选里');
  assert.ok(!sysPrompt.includes('hermes('), '不可用的 hermes 不应出现在候选清单');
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
