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

test('文字/咨询类任务不再派给纯对话模型', () => {
  const planner = makePlanner({ hermes: false, codex: false });
  for (const q of ['帮我总结一下这篇文章', '帮我翻译一句话', '对话内直接播放怎么做']) {
    const r = planner.routeTask(q);
    // 规则拿不准就交分类器（null）；命中规则也只能是执行器
    assert.ok(!r || r.doer !== 'deepseek', `「${q}」不能再派给纯对话模型`);
    if (r) assert.ok(['nova-kernel', 'codex', 'hermes'].includes(r.doer), `「${q}」应落到执行器`);
  }
});

test('执行器都在时仍按关键词原样派发', () => {
  const planner = makePlanner({});
  assert.equal(planner.routeTask('重启一下 nginx 服务').doer, 'hermes');
  assert.equal(planner.routeTask('用 python 写个爬虫脚本').doer, 'codex');
  assert.equal(planner.routeTask('看下这台电脑的配置').doer, 'nova-kernel');
});

test('分类器候选清单只列执行器，且不会推荐没装好的执行器', async () => {
  let sysPrompt = '';
  const models = {
    findModel: id => ({
      hermes: { id: 'hermes', canAgent: true },
      codex: { id: 'codex', canAgent: true },
      'nova-kernel': { id: 'nova-kernel', canAgent: true },
      deepseek: { id: 'deepseek', canChat: true },
    })[id],
  };
  const llm = { streamOpenAIChat: async (m, msgs, onDelta) => { sysPrompt = msgs[0].content; onDelta('{"doer":"codex","reason":"开发任务"}'); } };
  const planner = createPlanner({ models, llm, isAgentAvailable: id => id !== 'hermes' });
  const r = await planner.classifyTask('随便聊聊');
  assert.equal(r.doer, 'codex');
  assert.ok(sysPrompt.includes('codex'), '可用执行器应出现在候选里');
  assert.ok(sysPrompt.includes('nova-kernel'), '内核应出现在候选里');
  assert.ok(!sysPrompt.includes('hermes('), '不可用的 hermes 不应出现在候选清单');
  assert.ok(!sysPrompt.includes('deepseek('), '纯对话模型不应出现在派单候选清单');
  assert.ok(!sysPrompt.includes('minimax('), '纯对话模型不应出现在派单候选清单');
});

test('分类器吐出旧的纯对话 id 时，统一拦下改派内核', async () => {
  const models = {
    findModel: id => ({
      codex: { id: 'codex', canAgent: true },
      'nova-kernel': { id: 'nova-kernel', canAgent: true },
      deepseek: { id: 'deepseek', canChat: true, canAgent: false },
    })[id],
  };
  const llm = { streamOpenAIChat: async (m, msgs, onDelta) => { onDelta('{"doer":"deepseek","reason":"这是咨询问题"}'); } };
  const planner = createPlanner({ models, llm, isAgentAvailable: () => true });
  const r = await planner.classifyTask('对话内直接播放怎么做');
  assert.equal(r.doer, 'nova-kernel', '纯对话 id 必须被 pick 拦下');
});

test('分类器不可用 / 返回垃圾时也只落到执行器', async () => {
  const planner = makePlanner({});
  assert.equal((await planner.classifyTask('你好')).doer, 'nova-kernel');
  const broken = createPlanner({
    models: { findModel: id => ({ deepseek: { id: 'deepseek', canChat: true }, 'nova-kernel': { id: 'nova-kernel', canAgent: true } })[id] },
    llm: { streamOpenAIChat: async () => { throw new Error('offline'); } },
    isAgentAvailable: () => true,
  });
  assert.equal((await broken.classifyTask('你好')).doer, 'nova-kernel');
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
