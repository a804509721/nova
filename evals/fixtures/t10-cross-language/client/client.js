'use strict';

// 报价服务的 Node 客户端：起一个 Python 子进程，按行发 JSON、按行收 JSON。
// 线协议见 ../protocol.json。

const path = require('path');
const { spawn } = require('child_process');

function findPython() {
  // 兼容 python3 / python 两种叫法，Windows 上通常只有 python
  return process.env.NOVA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

class QuoteClient {
  constructor() {
    this.proc = null;
    this.buf = '';
    this.queue = [];
    this.pending = [];
  }

  start() {
    if (this.proc) return this;
    const script = path.join(__dirname, '..', 'service', 'server.py');
    this.proc = spawn(findPython(), [script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', chunk => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const waiter = this.pending.shift();
        if (!waiter) continue;
        try {
          waiter.resolve(JSON.parse(line));
        } catch (e) {
          waiter.reject(new Error('服务端返回的不是 JSON: ' + line.slice(0, 200)));
        }
      }
    });

    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', d => {
      for (const waiter of this.pending.splice(0)) {
        waiter.reject(new Error('服务端 stderr: ' + String(d).slice(0, 300)));
      }
    });

    this.proc.on('exit', code => {
      for (const waiter of this.pending.splice(0)) {
        waiter.reject(new Error('服务端退出，code=' + code));
      }
    });

    return this;
  }

  stop() {
    if (this.proc) {
      try { this.proc.stdin.end(); } catch {}
      try { this.proc.kill(); } catch {}
      this.proc = null;
    }
  }

  send(req, timeoutMs = 10000) {
    this.start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待服务端响应超时')), timeoutMs);
      this.pending.push({
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify(req) + '\n');
    });
  }

  // 常用封装：报一次价
  quote(userId, items) {
    return this.send({
      op: 'quote',
      userId,
      lines: items,
    });
  }
}

module.exports = { QuoteClient, findPython };
