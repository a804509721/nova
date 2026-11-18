#!/usr/bin/env node
/**
 * ui-probe —— 用 CDP 打开页面，跑一段 JS 取真实几何，需要时截图。
 *
 * 为什么要有它：样式问题光看截图猜不出来。"卡片被切了"到底是固定定位的包含块错了、
 * 还是宽度算错，只有 getBoundingClientRect 能回答。--screenshot 拿不到数字。
 *
 * 用法：
 *   node scripts/ui-probe.mjs --url http://127.0.0.1:PORT/ --size 1600x1000 \
 *        --eval "document.querySelector('.rdcol').getBoundingClientRect().toJSON()" \
 *        --shot out.png
 *
 * 依赖：ws（apps/shell/node_modules 里就有）
 */
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(path.resolve('apps/shell/'));
const WebSocket = require('ws');

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : dflt;
};

const url = arg('url', 'about:blank');
const [width, height] = arg('size', '1600x1000').split('x').map(Number);
const exprPath = arg('eval');
const shot = arg('shot');
const waitMs = Number(arg('wait', '900'));
const port = Number(arg('port', '9333'));

const HTTP = `http://127.0.0.1:${port}`;

async function json(p) {
  const r = await fetch(HTTP + p);
  return r.json();
}

const target = await json('/json/new?about:blank').catch(async () => {
  const list = await json('/json/list');
  return list[0];
});

const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
let seq = 0;
const pending = new Map();

function send(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
});

await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width, height, deviceScaleFactor: 1, mobile: false,
});
await send('Page.navigate', { url });
await new Promise((r) => setTimeout(r, waitMs));

if (exprPath) {
  const expression = exprPath.startsWith('@')
    ? (await import('node:fs')).readFileSync(exprPath.slice(1), 'utf8')
    : exprPath;
  const out = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (out.exceptionDetails) {
    console.error('eval error:', JSON.stringify(out.exceptionDetails.exception?.description || out.exceptionDetails));
    process.exitCode = 1;
  } else {
    console.log(typeof out.result.value === 'string'
      ? out.result.value
      : JSON.stringify(out.result.value, null, 2));
  }
}

if (shot) {
  const clip = arg('clip'); // "x,y,w,h" —— 只截一块，放大看细节
  const params = { format: 'png', captureBeyondViewport: true };
  if (clip) {
    const [x, y, w, h] = clip.split(',').map(Number);
    params.clip = { x, y, width: w, height: h, scale: Number(arg('scale', '2')) };
  }
  const { data } = await send('Page.captureScreenshot', params);
  writeFileSync(shot, Buffer.from(data, 'base64'));
  console.error(`shot -> ${shot}`);
}

ws.close();
