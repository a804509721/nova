// ============================================================
// Nova — 终端服务
// 用系统 `script` 命令创建伪终端(pseudo-terminal)，桥接 WebSocket
// 零原生依赖：node-pty 需编译，内网装不了；script 是系统自带命令
// 每个会话 = 一个交互式 shell（bash），stdin/stdout 走 pty
// 依赖注入：factory({ config }) → terminalService
// ============================================================
const { spawn } = require('child_process');

// 本地 safeSend：对 WebSocket 发送 JSON，失败静默
function safeSend(ws, obj) {
  try { if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); } catch {}
}

// Windows 的 cmd 按控制台代码页输出（中文机器是 GBK/936），而 WebSocket 上跑的是
// UTF-8。以前直接 chunk.toString('utf8')，「版本」被解成「��汾」，浏览器里就是一串
// 乱码方块。这里按块判断编码：能严格解成 UTF-8 就按 UTF-8，否则按 GBK。
// 块尾没写完的多字节序列留到下一块，避免把一个汉字劈成两半。
function makeWindowsDecoder() {
  let pending = Buffer.alloc(0);
  const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
  const looseUtf8 = new TextDecoder('utf-8');
  let gbk = null;
  try { gbk = new TextDecoder('gbk'); } catch { gbk = null; }

  // 结尾处像是「没写完的 UTF-8 序列」时，返回要留到下一块的字节数
  function tailPartial(b) {
    for (let back = 1; back <= 3 && back <= b.length; back++) {
      const byte = b[b.length - back];
      if ((byte & 0x80) === 0) return 0;            // 结尾是 ASCII，肯定完整
      if ((byte & 0xC0) === 0xC0) {                 // 多字节首字节
        const need = (byte & 0xE0) === 0xC0 ? 2 : (byte & 0xF0) === 0xE0 ? 3 : 4;
        return need > back ? back : 0;
      }
    }
    return 0;
  }

  return function decode(chunk) {
    let buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    pending = Buffer.alloc(0);
    const keep = tailPartial(buf);
    if (keep) {
      pending = Buffer.from(buf.subarray(buf.length - keep));
      buf = buf.subarray(0, buf.length - keep);
    }
    if (!buf.length) return '';
    try { return strictUtf8.decode(buf); }
    catch { return gbk ? gbk.decode(buf) : looseUtf8.decode(buf); }
  };
}

module.exports = function createTerminalService(config) {
  const sessions = new Map();   // id -> { proc, ws }
  let seq = 0;

  // 打开一个终端会话，返回 session id
  function open(ws, opts = {}) {
    const id = 't' + (++seq) + '_' + Date.now().toString(36);
    const isWin = process.platform === 'win32';
    const shell = opts.shell || (isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/bash');
    const cwd = opts.cwd || config.defaultProject || process.cwd();

    // Linux/macOS 用 script 创建 pty；Windows 直接使用 cmd 的标准输入输出管道。
    // 注意：这里**不加** `chcp 65001`。实测 cmd 在「管道 stdin + 65001」下遇到中文
    // 输入会卡在 "More?" 续行提示，会话直接不可用；保持默认代码页 + 上面的
    // 双编码解码，反而既能显示 cmd 自己的 GBK 中文，也能显示 node/git 的 UTF-8 中文。
    const proc = isWin
      ? spawn(shell, [], {
          cwd,
          env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn('script', ['-qfec', shell, '/dev/null'], {
          cwd,
          env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });

    // 输出转成 UTF-8 推给前端
    const decodeOut = isWin ? makeWindowsDecoder() : (chunk) => chunk.toString('utf8');
    proc.stdout.on('data', chunk => {
      try { safeSend(ws, { type: 'term_out', id, data: decodeOut(chunk) }); } catch {}
    });
    proc.stderr.on('data', chunk => {
      try { safeSend(ws, { type: 'term_out', id, data: decodeOut(chunk) }); } catch {}
    });
    proc.on('close', code => {
      try { safeSend(ws, { type: 'term_close', id, code }); } catch {}
      sessions.delete(id);
    });
    proc.on('error', err => {
      try { safeSend(ws, { type: 'term_close', id, code: -1, err: err.message }); } catch {}
      sessions.delete(id);
    });

    sessions.set(id, { proc, ws });
    return id;
  }

  // 用户键盘输入 → 写进 pty
  function input(id, data) {
    const s = sessions.get(id);
    if (s && s.proc && s.proc.stdin.writable) {
      s.proc.stdin.write(data);
      return true;
    }
    return false;
  }

  // 关闭会话（断开连接时清理）
  function close(id) {
    const s = sessions.get(id);
    if (s) {
      try { s.proc.kill('SIGTERM'); } catch {}
      sessions.delete(id);
    }
  }

  // 关闭该 WebSocket 关联的所有终端会话
  function closeByWs(ws) {
    for (const [id, s] of sessions) {
      if (s.ws === ws) {
        try { s.proc.kill('SIGTERM'); } catch {}
        sessions.delete(id);
      }
    }
  }

  return { open, input, close, closeByWs };
};