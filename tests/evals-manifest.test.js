'use strict';
// 评测清单的静态校验。
//
// 为什么值得单独测：`evals/run.js` 每跑一次要 10 分钟以上（12~20 分钟量级），
// 所以任务清单里写错一个文件名，往往要等到整轮跑完、某题 FAIL 才被发现——
// 而那时你分不清是"模型不行"还是"题目坏了"。
//
// 这里在毫秒级把「题目有没有配错」挡住：字段齐不齐、fixture 与 solution
// 是否真的存在、id 与文件名是否一致、有没有重复。
// 真正验题（fixture 必须红、solution 必须绿）仍归 `--self-check`，那是跑进程的事。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const EVALS = path.join(__dirname, '..', 'evals');
const TASKS_DIR = path.join(EVALS, 'tasks');
const FIXTURES = path.join(EVALS, 'fixtures');
const SOLUTIONS = path.join(EVALS, 'solutions');

const REQUIRED = ['id', 'title', 'category', 'difficulty', 'fixture', 'prompt', 'verify', 'solutionFile', 'timeoutMs'];

function taskFiles() {
  return fs.readdirSync(TASKS_DIR).filter(f => f.endsWith('.json')).sort();
}

function load(f) {
  const raw = fs.readFileSync(path.join(TASKS_DIR, f), 'utf8');
  try {
    return JSON.parse(raw);
  } catch (e) {
    assert.fail(`${f} 不是合法 JSON：${e.message}`);
  }
}

test('每个任务都有必需的字段，且类型正确', () => {
  for (const f of taskFiles()) {
    const t = load(f);
    for (const key of REQUIRED) {
      assert.ok(t[key] !== undefined && t[key] !== null && t[key] !== '', `${f} 缺字段 ${key}`);
    }
    assert.strictEqual(typeof t.id, 'string');
    assert.strictEqual(typeof t.prompt, 'string');
    assert.ok(t.prompt.length > 20, `${f} 的 prompt 太短，模型没有足够信息`);
    assert.strictEqual(typeof t.timeoutMs, 'number');
    assert.ok(t.timeoutMs >= 10000, `${f} 的 timeoutMs 太小（${t.timeoutMs}），正常任务跑不完`);
    assert.match(t.verify, /^node\s+\S+/, `${f} 的 verify 不是 node 命令：${t.verify}`);
  }
});

test('id 与文件名一致（便于按 id 定位与回放）', () => {
  for (const f of taskFiles()) {
    const t = load(f);
    assert.strictEqual(t.id, f.replace(/\.json$/, ''), `${f} 里的 id 是 ${t.id}`);
  }
});

test('id 唯一，fixture 不重复使用', () => {
  const ids = new Set();
  const fixtures = new Map();
  for (const f of taskFiles()) {
    const t = load(f);
    assert.ok(!ids.has(t.id), `重复的 id：${t.id}`);
    ids.add(t.id);
    assert.ok(!fixtures.has(t.fixture), `fixture 被两题共用：${t.fixture}（${fixtures.get(t.fixture)} / ${f}）`);
    fixtures.set(t.fixture, f);
  }
});

test('每个任务指向的 fixture 目录真的存在', () => {
  for (const f of taskFiles()) {
    const t = load(f);
    const dir = path.join(FIXTURES, t.fixture);
    assert.ok(fs.existsSync(dir), `${f} 指向的 fixture 不存在：evals/fixtures/${t.fixture}`);
    assert.ok(fs.statSync(dir).isDirectory(), `${f} 的 fixture 不是目录：${t.fixture}`);
  }
});

test('每个任务都有 solution 文件（--self-check 要用它证明题目可解）', () => {
  for (const f of taskFiles()) {
    const t = load(f);
    const sol = path.join(SOLUTIONS, t.solutionFile);
    assert.ok(fs.existsSync(sol), `${f} 缺 solution：evals/solutions/${t.solutionFile}`);
  }
});

test('solutions 里没有多余文件（避免改了题忘了改解）', () => {
  const used = new Set(taskFiles().map(f => load(f).solutionFile));
  for (const f of fs.readdirSync(SOLUTIONS)) {
    if (f.startsWith('.')) continue;
    assert.ok(used.has(f), `evals/solutions/${f} 没有任何任务引用，可能是改了题之后的残留`);
  }
});

test('目录结构没被破坏', () => {
  assert.ok(fs.existsSync(path.join(EVALS, 'run.js')), '缺 evals/run.js');
  assert.ok(fs.existsSync(TASKS_DIR), '缺 evals/tasks');
  assert.ok(fs.existsSync(FIXTURES), '缺 evals/fixtures');
  assert.ok(fs.existsSync(SOLUTIONS), '缺 evals/solutions');
});

test('任务数量与 README 描述的量级一致（防止清单被误删）', () => {
  const n = taskFiles().length;
  // 2026-12-07 从 11 题扩到 20 题（t12~t20 为跨 3 文件长任务），
  // 尺子不能再退回到饱和的小样本。
  assert.ok(n >= 20, `任务只剩 ${n} 条——如果不是有意删题，检查一下 tasks/`);
});
