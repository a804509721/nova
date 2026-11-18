#!/usr/bin/env node
/**
 * ws-reroute-check —— 复现并验证「发消息看不到回复，必须刷新」的那个根因。
 *
 * 场景（以前必挂）：
 *   1. 客户端 A 发 run，服务端在闭包里攥住 A 的 ws；
 *   2. A 断开（重连 / 心跳超时 / 服务重启），客户端换成 B；
 *   3. 老代码继续把 delta / flush / done 往死掉的 A 写 → B 一个字收不到 → 只能刷新。
 *
 * 现在：safeSend 发现目标 socket 不是 OPEN，就改投 getLiveWs()（最近说话的那条）。
 * 这个脚本做的就是把 1→2→3 跑一遍，看 B 到底有没有收到东西。
 *
 * 用法：node scripts/ws-reroute-check.mjs
 */
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(path.resolve('apps/shell/'));
const WebSocket = require('ws');
const fs = require('fs');

const base = process.env.NOVA_SHELL_URL || 'http://127.0.0.1:53988';
const tokFile = 'data/.auth-token';

async function getToken() {
  const html = await (await fetch(base + '/')).text();
  const m = html.match(/NOVA_TOKEN='([a-f0-9]{32,})'/);
  if (m) return m[1];
  try { return fs.readFileSync(tokFile, 'utf8').trim(); } catch { return ''; }
}

const token = await getToken();
if (!token) { console.error('拿不到 token'); process.exit(2); }
const wsUrl = base.replace(/^http/, 'ws') + '/ws?token=' + token;

const H = { 'x-nova-token': token, 'Content-Type': 'application/json' };
const conv = await (await fetch(base + '/api/conversations', {
  method: 'POST', headers: H, body: JSON.stringify({ title: '[自检] ws 改投' }),
})).json();

const convId = conv.id;
console.log('测试会话', convId);

const seen = { a: [], b: [] };

function open(tag) {
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'delta') seen[tag].push({ type: 'delta', text: m.text, convId: m.convId });
    else if (m.type === 'assistant_flush' || m.type === 'done' || m.type === 'start') seen[tag].push({ type: m.type, convId: m.convId });
  });
  return ws;
}

const waitOpen = (ws) => new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });

const a = open('a');
await waitOpen(a);
a.send(JSON.stringify({ type: 'run', convId, prompt: '只回复五个字：流式测试通过。不要调用任何工具。' }));
console.log('A 已发 run，1.2s 后断开 A 并开 B');

await new Promise((r) => setTimeout(r, 1200));
const lastSeq = 0;
try { a.terminate(); } catch {}
const b = open('b');
await waitOpen(b);
b.send(JSON.stringify({ type: 'resume', convId, lastSeq }));
console.log('B 已连接并请求补发，等 60s…');

await new Promise((r) => setTimeout(r, 60000));

const bText = seen.b.filter(x => x.type === 'delta').map(x => x.text).join('');
const bDone = seen.b.some(x => x.type === 'done');
const aText = seen.a.filter(x => x.type === 'delta').map(x => x.text).join('');

console.log(JSON.stringify({
  convId,
  A_断开前收到字数: aText.length,
  B_新连接收到字数: bText.length,
  B_收到_done: bDone,
  B_正文片段: bText.slice(0, 80),
  verdict: bText.length > 0 ? '修复生效：改投到了活连接' : '仍是老的：B 什么都没收到',
}, null, 2));

try { b.terminate(); } catch {}
await fetch(base + '/api/conversations/' + convId, { method: 'DELETE', headers: H }).catch(() => {});
process.exit(0);
