// 端到端确认：Nova → 内核 → 本地 Qwen 是否真能跑通一条完整任务。
// 用临时端口 + 临时数据目录，不碰用户会话。
// 用法: node tests/e2e-local-model.mjs [port] [token] [model]
const port = Number(process.argv[2] || 53998);
const token = process.argv[3] || 'testtoken';
const model = process.argv[4] || 'qwen38-unc';

const events = [];
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (o) => ws.send(JSON.stringify(o));

ws.onmessage = (e) => {
  let m; try { m = JSON.parse(e.data); } catch { return; }
  events.push(m);
  if (['error', 'done', 'notify'].includes(m.type)) {
    console.log('  ws ←', m.type, String(m.text || m.reason || '').slice(0, 90));
  }
};

function waitFor(pred, ms, label) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = events.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) return reject(new Error('超时：' + label));
      setTimeout(tick, 150);
    };
    tick();
  });
}

await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const t0 = Date.now();
send({ type: 'run', prompt: '只回复两个字：收到。不要调用任何工具。', model });

let done;
try {
  done = await waitFor((m) => m.type === 'done', 300000, 'done');
} catch (e) {
  console.log('❌ ' + e.message);
  console.log('最后 10 条事件:', events.slice(-10).map((x) => x.type + ':' + String(x.text || x.reason || '').slice(0, 60)));
  process.exit(1);
}

const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
const text = events.filter((m) => m.type === 'assistant_delta' || m.type === 'delta').map((m) => m.text).join('');
const tools = events.filter((m) => m.type === 'tool_call' || m.type === 'tool');
console.log(`\nrc=${done.rc}  真实耗时=${elapsed}s  工具事件=${tools.length}  文本长度=${text.length}`);
console.log('输出片段:', JSON.stringify(text.slice(0, 120)));

if (done.rc === 0) {
  console.log('\n✅ PASS：本地模型端到端可用');
  process.exit(0);
}
console.log('\n❌ FAIL：rc=' + done.rc + ' reason=' + (done.reason || ''));
process.exit(1);
