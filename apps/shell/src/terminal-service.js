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

// Windows 的 cmd 走管道 stdin 时只认 CRLF。单个 \r 会被它吞掉：既不回显、也不执行，
// 浏览器里表现就是「字能打出来、按回车没反应」。xterm 发来的回车是 \r，
// 所以写进 stdin 之前必须归一成 CRLF。（换行先归一再补，避免 \r\r\n）
function toWinStdin(data) {
  return String(data).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
}

// Windows 上 cmd 走的是管道而不是 pty，它只在**收到完整一行**时才把命令打印出来。
// 于是逐字符输入在浏览器里等于「看不见自己在敲什么」，回车后又「整行突然出现」。
// 这里由服务端代做本地回显（Linux 有真 pty，不需要这一套）：
//   - 普通字符：原样回显，记下这一行回显了多少列
//   - 退格：退一列抹掉
//   - 回车：把本行回显的字符用空格盖掉再退回行首，接着让 cmd 自己打印整行，
//     位置正好重合——既不会出现两遍，也不会把提示符擦掉
function localEcho(s, raw) {
  const tokens = raw.match(/\x1b\[[0-9;]*[A-Za-z]|\x1bO[A-Za-z]|[\s\S]/g) || [];
  let out = '';
  for (const ch of tokens) {
    const c = ch.charCodeAt(0);
    if (ch === '\x7f' || ch === '\b') {
      if (s.echoLen > 0) { s.echoLen--; out += '\b \b'; }
    } else if (ch === '\x03') {
      out += '^C';
      s.echoLen = 0;
    } else if (ch === '\r' || ch === '\n') {
      if (s.echoLen > 0) {
        out += '\b'.repeat(s.echoLen) + ' '.repeat(s.echoLen) + '\b'.repeat(s.echoLen);
      }
      s.echoLen = 0;
    } else if (c === 0x1b) {
      // 方向键等转义序列：cmd 的管道 stdin 没有行编辑，回显它只会把屏幕搞乱
    } else if (c >= 32 && c !== 0x7f) {
      out += ch;
      s.echoLen++;
    }
  }
  return out;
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

    sessions.set(id, { proc, ws, echoLen: 0 });   // echoLen：本地回显已占用的列数（仅 Windows）
    return id;
  }

  // 用户键盘输入 → 写进 pty
  function input(id, data) {
    const s = sessions.get(id);
    if (!s || !s.proc || !s.proc.stdin.writable) return false;
    const raw = String(data == null ? '' : data);
    if (process.platform === 'win32') {
      const echo = localEcho(s, raw);
      if (echo) safeSend(s.ws, { type: 'term_out', id, data: echo });
      s.proc.stdin.write(toWinStdin(raw));
      return true;
    }
    s.proc.stdin.write(raw);
    return true;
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