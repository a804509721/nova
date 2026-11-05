// ask_user 端到端测试：模拟外壳 adapter 与内核的完整往返
// spawn nova-acp.exe → initialize → chat/stream(让它必须提问) → 收到
// chat/userInputRequest → 回答 → 验证模型拿到答案后继续输出
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXE = path.join(ROOT, 'kernel', '.venv', 'Scripts', 'nova-acp.exe');
const models = JSON.parse(readFileSync(path.join(ROOT, 'apps', 'shell', 'models.json'), 'utf8'));
const mv = Array.isArray(models) ? models : (models.models || []);
const raw = mv.find(x => x.canChat && (x.apiKey || (x.channels || []).some(c => c.apiKey)));
const m = raw ? { ...(raw.channels && raw.channels[0] ? raw.channels[0] : {}), ...raw } : null;
if (!m || !m.apiKey) { console.error('no model with apiKey'); process.exit(1); }
console.log('model:', m.id || m.name);

const child = spawn(EXE, [], { cwd: path.join(ROOT, 'kernel'), env: {
  ...process.env,
  OPENAI_API_KEY: m.apiKey,
  OPENAI_BASE_URL: m.baseUrl || '',
  NOVA_DATA_DIR: path.join(ROOT, 'data'),
  NOVA_WORKSPACE: path.join(ROOT, 'workspace'),
  NOVA_ALLOW_OUTSIDE_WORKSPACE: '1',
}, stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.on('data', d => process.env.VERBOSE && console.error('[kernel-err]', String(d).slice(0, 300)));

let seq = 0;
const pending = new Map();
const lines = [];
let buf = '';
child.stdout.on('data', chunk => {
  buf += String(chunk);
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); continue; }
    if (msg.method === 'chat/userInputRequest') {
      console.log('✓ 收到提问:', JSON.stringify(msg.params.question).slice(0, 120));
      console.log('  选项:', JSON.stringify(msg.params.options));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { answer: '蓝色' } }) + '\n');
      console.log('→ 已回答: 蓝色');
    } else if (msg.method === 'chat/approvalRequest') {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { approved: true } }) + '\n');
    } else if (msg.method) {
      lines.push(msg.method);
    }
  }
});

function request(method, params, timeoutMs = 120000) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, timeoutMs);
  });
}

const init = await request('initialize', { protocolVersion: 1, interactive: true }, 20000);
if (init.error) { console.error('init failed', init.error); process.exit(1); }
console.log('✓ initialize OK');

// 强制提问的 prompt：不加选项，让它自由问
const res = await request('chat/stream', {
  message: '你好。请立即用 ask_user 工具问我一个问题：问我最喜欢什么颜色（给我红/绿/蓝三个选项）。拿到我的回答后，复述我的选择并说一声测试完成。这是测试流程，不要做别的事。',
  model: m.model || m.id,
  streamId: 'test-ask-' + Date.now(),
  approvalMode: 'none',
  autoApprove: true,
}, 180000).catch(e => { console.error('stream req failed:', e.message); process.exit(1); });
console.log('✓ chat/stream accepted, streamId =', res.result && res.result.streamId);

// 等 run 结束：单一解析器同时处理请求响应 / ask_user / 流通知
let fullText = '';
let buf2 = '';
child.stdout.removeAllListeners('data');
child.stdout.on('data', chunk => {
  buf2 += String(chunk);
  let idx;
  while ((idx = buf2.indexOf('\n')) >= 0) {
    const line = buf2.slice(0, idx).trim(); buf2 = buf2.slice(idx + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); continue; }
    if (msg.method === 'chat/userInputRequest') {
      console.log('✓ 收到提问:', JSON.stringify(msg.params.question).slice(0, 120));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { answer: '蓝色' } }) + '\n');
      console.log('→ 已回答: 蓝色');
    } else if (msg.method === 'chat/approvalRequest') {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { approved: true } }) + '\n');
    } else if (msg.method === 'chat/streamChunk') {
      fullText += (msg.params.delta || '');
    } else if (msg.method === 'chat/streamDone') {
      fullText += (msg.params.fullText || '');
    }
  }
});
const start = Date.now();
let done = false;
while (!done && Date.now() - start < 150000) {
  done = fullText.includes('测试完成');
  if (!done) await new Promise(r => setTimeout(r, 2000));
}
console.log(done ? '✓ 模型拿到答案后继续输出' : '✗ 超时未见最终输出');
console.log('--- 最终输出节选:', fullText.slice(-200).replace(/\n/g, ' '));
child.kill();
process.exit(done ? 0 : 1);
