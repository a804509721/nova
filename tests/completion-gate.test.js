'use strict';
// 完成度校验门回归。
// 靶心是 t04 那次事故：模型只读了 5 个文件、零写操作，却输出「修改已应用」
// 并附了一段带 ✓ 的假测试输出，而 changed=[] 就摆在系统里，没有一处代码
// 把它变成「不通过」。
const test = require('node:test');
const assert = require('node:assert');
const { verifyCompletion, classifyTool, pickCheckDir, isInternalPath } = require('../apps/shell/src/completion-gate');

const base = {
  rc: 0,
  stopped: false,
  text: '',
  hasGit: true,
  changedFiles: 0,
  fileWriteCalls: 0,
  shellCalls: 0,
};

const run = (over) => verifyCompletion(Object.assign({}, base, over));

test('声称已修改但本次写过文件、工作区零改动 → 判不通过', () => {
  // 前提：本次真的调用过写文件工具（fileWriteCalls>0）。t04 那次事故里
  // 模型是零写操作 + 编造测试输出，靠下面的 no-test-run 用例拦截。
  const r = run({ text: '修改已应用，pricing.js 的比较符已改为 >=。', fileWriteCalls: 1 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.verdict, 'contradiction');
  assert.strictEqual(r.code, 'no-file-change');
  assert.match(r.message, /没有任何文件变化/);
});

test('t04 现场复现：只读了文件、编造测试输出 → 判不通过', () => {
  // 零写操作 + 声称改了 + 贴了一段 ✓ —— 由「声称测试通过但没跑命令」拦截
  const r = run({
    text: '已完成修改。测试输出：\n✓ 12 passing (18ms)\n所有测试通过。',
    fileWriteCalls: 0,
    shellCalls: 0,
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'no-test-run');
});

test('续接问答复述上一轮成果（未写文件）→ 不误判（线上 2026-11-17）', () => {
  // 用户问「嗯 好了吗」，模型只跑了 2 次查询命令，回答里复述上一轮
  // 已经做好的 catchup-plan.html「已上线」「重启已生效」。本次 fileWriteCalls=0，
  // 这些「已修改/已生效」是对历史的汇报，不是声称本次改动，必须放行。
  const r = run({
    text: '好了，页面已上线并验证通过。……重启已生效，两页都在。',
    changedFiles: 0, fileWriteCalls: 0, shellCalls: 2,
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, 'no_evidence');
  assert.strictEqual(r.code, 'chat-only');
});

test('声称测试通过但一次命令都没跑 → 判不通过', () => {
  const r = run({
    text: '改完文件后测试通过。',
    changedFiles: 2,
    fileWriteCalls: 1,
    shellCalls: 0,
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'no-test-run');
});

test('真跑过命令才认「测试通过」', () => {
  const r = run({ text: '测试通过，12 passing。', shellCalls: 3 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.code, 'chat-only');
});

test('有真实改动 → 通过且记为 verified', () => {
  const r = run({ text: '修改已应用。', changedFiles: 1, fileWriteCalls: 1 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, 'verified');
  assert.strictEqual(r.code, 'changed');
});

test('纯问答不该被误杀', () => {
  const r = run({ text: '这个项目用的是 Node + Python 双进程架构。' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, 'no_evidence');
  assert.strictEqual(r.code, 'chat-only');
  assert.strictEqual(r.message, '');
});

test('疑问句不算「声称已修改」', () => {
  const r = run({ text: '需要修改这个文件吗？还是保持原样？' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.code, 'chat-only');
});

test('调用过写文件工具但没落盘 → 放行但告警', () => {
  const r = run({ text: '处理完了。', fileWriteCalls: 1, changedFiles: 0 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, 'no_evidence');
  assert.strictEqual(r.code, 'write-no-diff');
  assert.match(r.message, /没有产生任何变化/);
});

test('用户主动停止 → 跳过校验，不重复判罚', () => {
  const r = run({ stopped: true, text: '修改已应用。' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, 'skipped');
  assert.strictEqual(r.code, 'stopped');
});

test('执行器自己失败 → 跳过校验', () => {
  const r = run({ rc: 1, text: '已修改' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, 'skipped');
  assert.strictEqual(r.code, 'rc-nonzero');
});

test('非 git 目录 → 不冤枉也不背书', () => {
  const r = run({ hasGit: false, text: '修改已应用。' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.verdict, 'unverifiable');
  assert.match(r.message, /不是 git 仓库/);
});

test('缺字段不炸', () => {
  assert.strictEqual(verifyCompletion({}).verdict, 'unverifiable');
  assert.strictEqual(verifyCompletion({}).ok, true);
  assert.strictEqual(verifyCompletion(null).ok, true);
  assert.strictEqual(verifyCompletion(undefined).ok, true);
});

test('取证目录：默认锁工作区，跨工作区放开时跟到仓库根', () => {
  const ws = '/nova/workspace';
  const root = '/nova';
  assert.strictEqual(pickCheckDir({ workspaceDir: ws, rootDir: root }), ws);
  assert.strictEqual(pickCheckDir({ allowOutside: false, workspaceDir: ws, rootDir: root }), ws);
  assert.strictEqual(pickCheckDir({ allowOutside: true, workspaceDir: ws, rootDir: root }), root);
  // 开了跨工作区但没给 rootDir，退回工作区，取证不能落空
  assert.strictEqual(pickCheckDir({ allowOutside: true, workspaceDir: ws }), ws);
  // 缺字段不炸
  assert.strictEqual(pickCheckDir(), undefined);
});

test('内部文件：任意层级的 .nova/ 都过滤，正常源码路径不误伤', () => {
  assert.strictEqual(isInternalPath('.nova/checkpoints/blobs/x'), true);
  assert.strictEqual(isInternalPath('../.nova/state.json'), true);
  assert.strictEqual(isInternalPath('apps/shell/.nova/checkpoints/blobs/x'), true);
  assert.strictEqual(isInternalPath('apps/shell/src/agent-service.js'), false);
  assert.strictEqual(isInternalPath('kernel/nova_kernel/core/prompt_builder.py'), false);
  assert.strictEqual(isInternalPath('.novafile/x'), false); // .nova 必须是完整目录段
  assert.strictEqual(isInternalPath(''), false);
  assert.strictEqual(isInternalPath(null), false);
});

test('跨轮复述：测试在上一轮跑完、本轮零命令 → 不误判（c91fced 现场）', () => {
  // 线上 c91fced：模型上一轮真跑了 352 个测试，用户一句「你煞笔 不回复了」
  // 把「复述结果」切成新一轮，本轮 shellCalls=0。上一轮有终端调用就该放行。
  const r = run({
    text: '改动已经提交，352 个测试全部通过；只有重启接口的鉴权没有通过。',
    changedFiles: 0, fileWriteCalls: 0, shellCalls: 0,
    prevTurnHadShell: true,
  });
  assert.strictEqual(r.ok, true);
});

test('跨轮复述但有前轮命令证据也不能给空口声称背书（隔轮不算）', () => {
  // 没有 prevTurnHadShell 时仍是原判：本轮零命令 + 声称测试通过 → 拦。
  const r = run({
    text: '测试通过。', changedFiles: 0, fileWriteCalls: 0, shellCalls: 0,
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'no-test-run');
});

test('工具分类：写文件 / 跑命令 / 其它', () => {
  assert.strictEqual(classifyTool('write_file'), 'write');
  assert.strictEqual(classifyTool('apply_patch'), 'write');
  assert.strictEqual(classifyTool('terminal'), 'shell');
  assert.strictEqual(classifyTool('pwsh'), 'shell');
  assert.strictEqual(classifyTool('read_file'), 'other');
  assert.strictEqual(classifyTool('write_file(path="a")'), 'write');
  assert.strictEqual(classifyTool(''), 'other');
  assert.strictEqual(classifyTool(null), 'other');
});
