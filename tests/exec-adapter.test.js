'use strict';
// 执行器启动层回归。
//
// 靶心是两个「看起来跑通、其实从未跑起来」的适配器：
//   codex / hermes 都用 spawn('/bin/sh', ['-c', ...]) 起进程，而 Windows 没有
//   /bin/sh —— 于是这两个通道在 Windows 上必然 ENOENT，被 onTool('✗ 启动失败')
//   吞掉之后，用户只看到"这个 agent 不好用"。
// 另外 hermes 传的是 `-z ... --stream`，而 `-z` 根本没有 --stream 选项。
const test = require('node:test');
const assert = require('node:assert');
const {
  buildHermesArgv, parseHermesEvent, splitLines, buildCodexArgv,
  isShim, winQuote, resolveBin, parseDshEvent, probeBin, explainSpawnError,
} = require('../apps/shell/src/agents/exec');

/* ---------------- Hermes argv ---------------- */

test('hermes 用 chat --query-file --format stream-json', () => {
  const { exe, args } = buildHermesArgv({ bin: '/usr/bin/hermes', queryFile: '/tmp/q.txt' });
  assert.strictEqual(exe, '/usr/bin/hermes');
  assert.deepStrictEqual(args.slice(0, 6),
    ['chat', '--query-file', '/tmp/q.txt', '--format', 'stream-json', '--quiet']);
});

test('hermes 参数里不能再出现 -z 或 --stream（旧实现在这两个上失败）', () => {
  const { args } = buildHermesArgv({ bin: 'hermes', queryFile: 'q.txt' });
  assert.ok(!args.includes('--stream'), '`-z` 没有 --stream 选项，传了就是 usage error');
  assert.ok(!args.includes('-z'), '`-z` 只输出最终文本，拿不到工具事件');
  assert.ok(args.includes('stream-json'));
});

test('hermes 带上 --source 避免污染用户自己的会话列表', () => {
  const { args } = buildHermesArgv({ bin: 'hermes', queryFile: 'q.txt' });
  const i = args.indexOf('--source');
  assert.notStrictEqual(i, -1);
  assert.strictEqual(args[i + 1], 'nova');
});

test('hermes 可选的 model / provider 透传', () => {
  const { args } = buildHermesArgv({
    bin: 'hermes', queryFile: 'q.txt', model: 'anthropic/claude-x', provider: 'openrouter',
  });
  assert.deepStrictEqual(args.slice(args.indexOf('--provider')), ['--provider', 'openrouter', '--model', 'anthropic/claude-x']);
});

test('hermes 缺参必须报错，不能静默起一个空 prompt', () => {
  assert.throws(() => buildHermesArgv({ queryFile: 'q.txt' }), /bin/);
  assert.throws(() => buildHermesArgv({ bin: 'hermes' }), /queryFile/);
});

/* ---------------- stream-json 解析 ---------------- */

test('text 事件映射成 delta', () => {
  const ev = parseHermesEvent(JSON.stringify({ type: 'text', text: '你好' }));
  assert.strictEqual(ev.kind, 'delta');
  assert.strictEqual(ev.text, '你好');
});

test('tool_use 映射成 tool_start（带 input）', () => {
  const ev = parseHermesEvent(JSON.stringify({ type: 'tool_use', name: 'bash', input: { command: 'ls' } }));
  assert.strictEqual(ev.kind, 'tool_start');
  assert.strictEqual(ev.name, 'bash');
  assert.deepStrictEqual(ev.input, { command: 'ls' });
});

test('tool_result 保留 is_error 与耗时', () => {
  const ev = parseHermesEvent(JSON.stringify({
    type: 'tool_result', name: 'bash', output: 'boom', is_error: true, duration_ms: 42,
  }));
  assert.strictEqual(ev.kind, 'tool_result');
  assert.strictEqual(ev.isError, true);
  assert.strictEqual(ev.output, 'boom');
  assert.strictEqual(ev.durationMs, 42);
});

test('result 事件带 exit_code 与 tokens', () => {
  const ev = parseHermesEvent(JSON.stringify({
    type: 'result', exit_code: 2, text: 'done', tokens: { input: 10, output: 20, total: 30 },
  }));
  assert.strictEqual(ev.kind, 'result');
  assert.strictEqual(ev.exitCode, 2);
  assert.strictEqual(ev.tokens.total, 30);
});

test('system/init 映射成 session', () => {
  const ev = parseHermesEvent(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'm' }));
  assert.strictEqual(ev.kind, 'session');
  assert.strictEqual(ev.sessionId, 's1');
});

test('非 JSON 行当日志，绝不进正文', () => {
  const ev = parseHermesEvent('Reading config...');
  assert.strictEqual(ev.kind, 'log');
  assert.strictEqual(ev.text, 'Reading config...');
});

test('未知类型静默忽略', () => {
  assert.strictEqual(parseHermesEvent(JSON.stringify({ type: 'whatever' })).kind, 'ignore');
  assert.strictEqual(parseHermesEvent('{"type":"text","text":"x"}').kind, 'delta');
});

/* ---------------- 行缓冲 ---------------- */

test('splitLines 保留不完整的尾行', () => {
  const [lines, rest] = splitLines('a\nb\n{"type":"te');
  assert.deepStrictEqual(lines, ['a', 'b']);
  assert.strictEqual(rest, '{"type":"te');
});

test('完整事件序列（模拟一次真实流）', () => {
  const stream = [
    '{"type":"system","subtype":"init","session_id":"s1","model":"m"}',
    '{"type":"text","text":"我先看看"}',
    '{"type":"tool_use","name":"bash","input":{"command":"ls"}}',
    '{"type":"tool_result","name":"bash","output":"a.js","is_error":false}',
    '{"type":"result","exit_code":0,"text":"完成","tokens":{"total":5}}',
  ].join('\n');
  const [lines] = splitLines(stream + '\n');
  const kinds = lines.map(l => parseHermesEvent(l).kind);
  assert.deepStrictEqual(kinds, ['session', 'delta', 'tool_start', 'tool_result', 'result']);
});

/* ---------------- Codex argv ---------------- */

test('codex 首轮：exec + 沙箱 -c 参数分开传', () => {
  const { exe, args } = buildCodexArgv({ bin: 'codex', prompt: '你好' });
  assert.strictEqual(exe, 'codex');
  assert.deepStrictEqual(args.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
  assert.ok(args.includes('-c'));
  assert.ok(args.includes('sandbox_mode="workspace-write"'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.strictEqual(args[args.length - 1], '你好');
});

test('codex 续聊：resume + 会话 id 在 prompt 之前', () => {
  const { args } = buildCodexArgv({ bin: 'codex', prompt: '继续', resumeId: 'th_123' });
  assert.deepStrictEqual(args.slice(0, 3), ['exec', 'resume', '--json']);
  const iId = args.indexOf('th_123');
  assert.notStrictEqual(iId, -1);
  assert.strictEqual(iId, args.length - 2, 'id 必须在 prompt 前面');
});

test('codex 沙箱 off 走 bypass，不再带 -c 沙箱参数', () => {
  const { args } = buildCodexArgv({ bin: 'codex', prompt: 'x', sandbox: 'off' });
  assert.ok(args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!args.some(a => String(a).startsWith('sandbox_mode=')));
});

test('codex 网络开关影响 sandbox 配置', () => {
  const net = (v) => buildCodexArgv({ bin: 'codex', prompt: 'x', network: v }).args.join(' ');
  assert.match(net(false), /network_access=false/);
  assert.match(net(true), /network_access=true/);
});

test('codex 缺 bin 报错', () => {
  assert.throws(() => buildCodexArgv({ prompt: 'x' }), /bin/);
});

/* ---------------- dsh（SSE） ---------------- */

test('dsh：delta 与 done 的基本映射', () => {
  assert.deepStrictEqual(parseDshEvent({ delta: '你好' }), { kind: 'delta', text: '你好' });
  const d = parseDshEvent({ done: true, code: 2, elapsed: '1.2' });
  assert.strictEqual(d.kind, 'done');
  assert.strictEqual(d.code, 2);
  assert.strictEqual(d.elapsed, '1.2');
});

test('dsh：done 缺 code 时按 0 处理（别把成功当失败）', () => {
  assert.strictEqual(parseDshEvent({ done: true }).code, 0);
});

test('dsh：三种字段名都认（tool_call / toolCall / tool_use）', () => {
  const shapes = [
    { tool_call: { name: 'bash', input: { command: 'ls' } } },
    { toolCall: { name: 'bash', input: { command: 'ls' } } },
    { tool_use: { name: 'bash', input: { command: 'ls' } } },
  ];
  for (const s of shapes) {
    const ev = parseDshEvent(s);
    assert.strictEqual(ev.kind, 'tool', JSON.stringify(s));
    assert.strictEqual(ev.tool, 'bash');
    assert.match(ev.args, /command/);
  }
});

test('dsh：有 output 视为完成，没有视为执行中', () => {
  const running = parseDshEvent({ tool_call: { name: 'bash', input: {} } });
  assert.strictEqual(running.status, 'running');
  const done = parseDshEvent({ tool_call: { name: 'bash', input: {}, output: 'ok' } });
  assert.strictEqual(done.status, 'done');
  assert.strictEqual(done.output, 'ok');
});

test('dsh：纯文本 tool 事件退化成一行卡片，而不是丢弃', () => {
  const ev = parseDshEvent({ tool: '⚙ ls -la' });
  assert.strictEqual(ev.kind, 'tool');
  assert.match(ev.tool, /ls/);
});

test('dsh：不认识的事件忽略，绝不塞进正文', () => {
  assert.strictEqual(parseDshEvent({ whatever: 1 }).kind, 'ignore');
  assert.strictEqual(parseDshEvent({}).kind, 'ignore');
  assert.strictEqual(parseDshEvent(null).kind, 'ignore');
  assert.strictEqual(parseDshEvent('字符串').kind, 'ignore');
});

/* ---------------- 平台小工具 ---------------- */

test('isShim 只认 .cmd/.bat', () => {
  assert.strictEqual(isShim('C:\\npm\\hermes.cmd'), true);
  assert.strictEqual(isShim('hermes.bat'), true);
  assert.strictEqual(isShim('hermes.exe'), false);
  assert.strictEqual(isShim(''), false);
});

test('winQuote 只在真的需要时加引号', () => {
  assert.strictEqual(winQuote('simple'), 'simple');
  assert.strictEqual(winQuote(''), '""');
  assert.strictEqual(winQuote('has space'), '"has space"');
  assert.strictEqual(winQuote('a&b'), '"a&b"');
  assert.strictEqual(winQuote('say "hi"'), '"say ""hi"""');
});

test('resolveBin 解析不到就原样返回（不抛）', () => {
  assert.strictEqual(resolveBin('definitely-not-a-real-binary-xyz'), 'definitely-not-a-real-binary-xyz');
});

/* ---------------- 可用性探测（probeBin）----------------
 * 起因：没装 codex 的机器上，用户一点发送就收获一屏「spawn EPERM」。
 * 探测必须是纯 fs 的（不起子进程），这样在连 spawn 都被拒的环境里也能诚实回答。 */

test('probeBin：PATH 里存在的可执行文件 → true；不存在 → false', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-probe-'));
  const IS_WIN = process.platform === 'win32';
  const name = 'nova-probe-fake';
  fs.writeFileSync(path.join(dir, name + (IS_WIN ? '.exe' : '')), IS_WIN ? 'MZ' : '#!/bin/sh\n');
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = IS_WIN ? (dir + ';' + oldPath) : (dir + ':' + oldPath);
    assert.strictEqual(probeBin(name), true, '刚放进 PATH 的假二进制必须能找到');
    assert.strictEqual(probeBin('definitely-not-a-real-binary-xyz'), false);
    assert.strictEqual(probeBin(''), false);
  } finally {
    process.env.PATH = oldPath;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('probeBin：显式路径存在 → true；不存在时按 basename 退回 PATH 找（与 resolveBin 同语义）', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-probe2-'));
  const IS_WIN = process.platform === 'win32';
  const name = 'nova-probe-fake2';
  const file = path.join(dir, name + (IS_WIN ? '.exe' : ''));
  fs.writeFileSync(file, IS_WIN ? 'MZ' : '#!/bin/sh\n');
  const oldPath = process.env.PATH;
  try {
    assert.strictEqual(probeBin(file), true, '绝对路径直指文件必须 true');
    process.env.PATH = IS_WIN ? (dir + ';' + oldPath) : (dir + ':' + oldPath);
    // 配置的默认路径不存在（如 ~/.npm-global/bin/codex 之于 Windows）→ 退回 PATH 找同名
    const bogus = path.join(IS_WIN ? 'C:\\' : '/', 'definitely-missing-dir', name);
    assert.strictEqual(probeBin(bogus), true, '显式路径缺失时应退回 PATH 按 basename 探测');
  } finally {
    process.env.PATH = oldPath;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

/* ---------------- 报错翻译（explainSpawnError）----------------
 * 「spawn EPERM」是天书；每种错误码都要给出用户能执行的下一步。 */

test('explainSpawnError：ENOENT → 说清"没找到"+ 去哪配置', () => {
  const s = explainSpawnError('codex', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }));
  assert.match(s, /codex/);
  assert.match(s, /没有找到|ENOENT/);
  assert.match(s, /设置|安装/);
});

test('explainSpawnError：EPERM/EACCES → 说清"被拒"+ 给替代出路', () => {
  for (const code of ['EPERM', 'EACCES']) {
    const s = explainSpawnError('hermes', Object.assign(new Error('spawn ' + code), { code }));
    assert.match(s, /hermes/);
    assert.match(s, /拒绝/);
    assert.match(s, /nova-kernel|其它/);
  }
});

test('explainSpawnError：未知错误保留原始信息，不吞', () => {
  const s = explainSpawnError('codex', Object.assign(new Error('weird failure'), { code: 'EWEIRD' }));
  assert.match(s, /weird failure/);
});
