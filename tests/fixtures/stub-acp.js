// 假 ACP 执行器：只实现测试需要的三个方法
//   initialize   → 回空 result
//   chat/stream  → 立刻回 streamId，随后发一条 chat/toolCall 然后"卡住"（不主动结束）
//   chat/cancel  → 回 cancelled，但不自己发 streamDone（真实内核被 task.cancel 后也不会补 done）
// 用途：验证外壳在用户点停止时能不能靠 cancel 的收尾解锁会话。
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));

function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'chat/stream') {
    send({ jsonrpc: '2.0', id: msg.id, result: { streamId: 'stub-stream-1', sessionId: 'stub-sess-1' } });
    // 稍微延后，模拟"已经开始干活了"
    setTimeout(() => {
      send({
        jsonrpc: '2.0', method: 'chat/toolCall',
        params: { streamId: 'stub-stream-1', id: 'stub-tool-1', name: 'terminal', arguments: { command: 'node -e "setTimeout(()=>{},1e9)"' } },
      });
    }, 30);
    return;
  }
  if (msg.method === 'chat/cancel') {
    send({ jsonrpc: '2.0', id: msg.id, result: { cancelled: true } });
    return;
  }
  if (msg.id != null) send({ jsonrpc: '2.0', id: msg.id, result: {} });
}
