// 图片多模态直传链路守卫：前端 → WS → 外壳 → 内核适配器。
// 防止再退化成「图片上传成 /uploads 链接文字，模型看不到像素」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const chat = read('apps/shell/web/js/views/chat.js');
const ws = read('apps/shell/src/ws-handler.js');
const svc = read('apps/shell/src/agent-service.js');
const adapter = read('apps/shell/src/agents/nova-kernel.adapter.js');

test('前端把图片 base64 塞进 payload.images，不再降级成附件链接', () => {
  assert.match(chat, /imgDataB64\.push\(dataB64\)/, '未收集图片 base64');
  assert.match(chat, /payload\.images\s*=\s*imgDataB64/, 'run payload 未带 images');
  // 老逻辑：图片上传后拼 [附件图片: url] —— 不该再出现在发送路径
  assert.doesNotMatch(chat, /\[附件图片:/, '仍把图片降级成附件链接文字');
});

test('WS 归一化 chat 消息时提取 image_url 块，并透传 images', () => {
  assert.match(ws, /c\.type !== 'image_url'/, 'chat 归一化未识别 image_url 块');
  assert.match(ws, /images:\s*\[\.\.\.\(msg\.images \|\| \[\]\), \.\.\.images\]/, '归一化未合并图片');
  assert.match(ws, /startRun\(ws, modelCfg, prompt, convId, images\)/, 'run 未把 images 传给 startRun');
});

test('外壳 startRun→dispatchRun→nova-kernel 全程透传 images', () => {
  assert.match(svc, /function startRun\(ws, modelCfg, prompt, convId, images(?:,\s*\w+)?\)/, 'startRun 未接收 images');
  assert.match(svc, /dispatchRun\(modelCfg, sendPrompt,[\s\S]*?diffDir, images(?:,\s*\w+)*\)/, 'dispatchRun 未收到 images');
  assert.match(svc, /novaKernel\.run\(mc, p,[\s\S]*?thinking, images(?:,\s*\w+)*\)/, '适配器 run 未收到 images');
});

test('适配器把 images 写进 chat/stream 请求', () => {
  assert.match(adapter, /\{\s*images:\s*images\.filter/, 'chat/stream 请求未带 images');
});
