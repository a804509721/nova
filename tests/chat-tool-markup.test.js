'use strict';
// 工具调用标记不该被当正文吐给用户。
//
// 真实事故（纯对话模式时代）：用户问「帮我看下当前电脑的配置」，界面上出现
//     <｜tool▁calls｜>
//     <｜tool▁invoke name="Bash"｜>{"command":"uname -a"}<｜/tool▁invoke｜>
//     <｜/tool▁calls｜>
// 加一句「完成 (0s)」——看起来就是"模型变智障了"。
//
// 三层防护，逐层钉死：
//   1. 流式过滤器整段吞掉工具块（含被切碎成多个 delta 的情况）
//   2. 收尾兜底：停在工具块里不留半截标记
//   3. 路由：本机信息类任务必须派给 Agent
//
// 现在 Nova 已统一为 agent 单模式，纯对话执行路径整体移除。过滤器模块与
// 这些单测保留下来：万一将来有人把直连模型的路径加回来，防护还在。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createToolMarkupStripper } = require('../apps/shell/src/tool-markup-filter');

const BLOCK = '<｜tool▁calls｜>\n<｜tool▁invoke name="Bash"｜>{"command":"uname -a"}<｜/tool▁invoke｜>\n<｜/tool▁calls｜>';

test('整块工具标记被吞掉，前后正文保留', () => {
  const s = createToolMarkupStripper();
  const out = s.push('我来查一下。\n' + BLOCK + '\n查到了：', ) + s.push('内存 32G。') + s.end();
  assert.ok(!out.includes('tool'), '不能残留 tool 标记: ' + out);
  assert.ok(!out.includes('uname'), '不能残留工具参数');
  assert.match(out, /我来查一下/, '前面的正文要保留');
  assert.match(out, /内存 32G/, '后面的正文要保留');
  assert.strictEqual(s.hadMarkup, true);
});

test('被切碎成多个 delta 也能吞干净（流式的真实形态）', () => {
  const s = createToolMarkupStripper();
  let out = '';
  for (const ch of BLOCK) out += s.push(ch);
  out += s.end();
  assert.strictEqual(out.trim(), '', '纯标记输入应输出空: ' + JSON.stringify(out));
  assert.strictEqual(s.hadMarkup, true);
});

test('半角竖线写法（<|tool_calls|>）同样处理', () => {
  const s = createToolMarkupStripper();
  const out = s.push('A<|tool_calls|><|invoke name="Bash"|>{"command":"ls"}<|/invoke|><|/tool_calls|>B') + s.end();
  assert.strictEqual(out, 'AB');
});

test('没有标记的普通文本原样输出（不能误伤正常回答）', () => {
  const text = '这是一段正常回答，包含 <html> 标签和 1 < 2 这种比较。';
  const s = createToolMarkupStripper();
  const out = s.push(text) + s.end();
  assert.strictEqual(out, text);
  assert.strictEqual(s.hadMarkup, false);
});

test('收尾兜底：流停在工具块中间时不吐半截标记', () => {
  const s = createToolMarkupStripper();
  const partial = s.push('回答：<｜tool▁calls｜><｜tool▁invoke name="Bash"');
  const tail = s.end();
  const all = partial + tail;
  assert.ok(!all.includes('<｜'), '不能把半截标记吐给用户: ' + JSON.stringify(all));
});

test('路由：本机配置类问题必须派给 Agent', () => {
  const createPlanner = require('../apps/shell/src/planner');
  const models = { findModel: () => null };
  const planner = createPlanner({ models, llm: {} });
  for (const q of [
    '帮我看下当前电脑的配置',
    '这台机器的内存多大',
    '查一下本机 CPU 型号',
    '磁盘空间还剩多少',
    '我想知道系统信息',
  ]) {
    const r = planner.routeTask(q);
    assert.ok(r, '这条不该落到分类器（会判成对话）: ' + q);
    assert.ok(/kernel|codex|hermes/.test(r.doer), '必须派给 Agent，实际派给: ' + r.doer + ' / ' + q);
  }
});

test('路由：普通闲聊不再落到纯对话模型', () => {
  const createPlanner = require('../apps/shell/src/planner');
  const planner = createPlanner({ models: { findModel: () => null }, llm: {} });
  // 翻译不再有「对话/文字 → deepseek」这条规则：规则拿不准交分类器，
  // 而分类器只在执行器里选，最终落到内核。
  const tr = planner.routeTask('帮我翻译一句话');
  assert.ok(!tr || tr.doer !== 'deepseek', '不能再派给纯对话模型: ' + JSON.stringify(tr));
  // 纯寒暄规则拿不准 → 交给分类器（null）
  assert.strictEqual(planner.routeTask('你好呀'), null);
  // 但"电脑配置"类不能漏
  const cfg = planner.routeTask('帮我看下当前电脑的配置');
  assert.ok(cfg && /kernel|codex|hermes/.test(cfg.doer), '电脑配置必须派给 Agent');
});

test('源码守卫：协议层不再存在纯对话执行路径', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps', 'shell', 'src', 'ws-handler.js'), 'utf8');
  assert.ok(!src.includes('NEED_AGENT_HINT'), '纯对话兜底提示已随该路径一起废弃');
  assert.ok(!src.includes('createToolMarkupStripper('), '协议层不该再直连模型流式输出');
  assert.ok(!src.includes('withPersona('), '协议层不该再组装聊天消息');
  assert.ok(!src.includes('Nova 判断'), '内部派单不该当消息发给用户');
  assert.ok(!src.includes("mode: 'chat'"), '不应再有 chat 模式的 done 事件');
  // 老客户端的 type:'chat' 仍要被归一化，不能静默丢弃
  assert.match(src, /msg\.type === 'chat'/, '缺少老协议归一化');
  assert.match(src, /type: 'run', prompt:/, '老协议必须归一化成一次 agent run');
});
