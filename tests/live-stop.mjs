// 现场复现：任务在跑 → 点停止 → 再发一条消息，必须能发出去。
// 用法：node tests/live-stop.mjs [port] [token] [model]
const port = Number(process.argv[2] || 53999);
const token = process.argv[3] || 'testtoken';
const model = process.argv[4] || 'qwen38-unc';

const events = [];
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (o) => ws.send(JSON.stringify(o));

function waitFor(pred, ms, label) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = events.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) return reject(new Error('超时等待：' + label));
      setTimeout(tick, 100);
    };
    tick();
  });
}

ws.onmessage = (e) => {
  let m;
  try { m = JSON.parse(e.data); } catch { return; }
  events.push(m);
  const brief = m.text || m.reason || '';
  if (['start', 'done', 'error', 'tool'].includes(m.type)) {
    console.log('  ws ←', m.type, brief ? String(brief).slice(0, 70) : '');
  }
};

(async () => {
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  console.log('WS 已连接');

  console.log('\n[1] 发第一条任务（模型是假端点，会一直挂着）');
  send({ type: 'run', prompt: '列出当前目录', model });
  const start = await waitFor((m) => m.type === 'start', 60000, 'start');
  const convId = start.convId;
  console.log('  会话 =', convId);
  // 给内核时间真正建立起 stream（python 启动 + chat/stream）
  await sleep(12000);

  console.log('\n[2] 点停止');
  const t0 = Date.now();
  const beforeDone = events.length;
  send({ type: 'stop', convId });
  await waitFor((m) => m.type === 'done' && events.indexOf(m) >= beforeDone, 20000, 'done');
  console.log('  停止收尾耗时 =', Date.now() - t0, 'ms');
  const stoppedMsg = events.find((m) => m.type === 'tool' && String(m.text).includes('已停止'));
  console.log('  收到「已停止」=', !!stoppedMsg);

  console.log('\n[3] 立刻再发一条（关键：不该再被"上一条任务还没跑完"挡住）');
  const before = events.length;
  send({ type: 'run', prompt: '再列一次目录', model, convId });
  const r = await Promise.race([
    waitFor((m) => m.type === 'start' && events.indexOf(m) >= before, 30000, '第二次 start').then(() => 'ok'),
    waitFor((m) => m.type === 'error' && events.indexOf(m) >= before, 30000, '第二次 error').then((m) => 'err:' + m.text),
  ]);
  if (r === 'ok') {
    console.log('  ✅ 第二条被接受了');
  } else {
    console.log('  ❌ 仍然被挡住 →', r);
  }

  // 收拾干净
  send({ type: 'stop', convId });
  await sleep(800);
  ws.close();
  process.exit(r === 'ok' ? 0 : 1);
})().catch((e) => { console.error('FAIL:', e.message); process.exit(2); });
