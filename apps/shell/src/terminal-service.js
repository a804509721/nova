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

module.exports = function createTerminalService(config) {
  const sessions = new Map();   // id -> { proc, ws }
  let seq = 0;

  // 打开一个终端会话，返回 session id
  function open(ws, opts = {}) {
    const id = 't' + (++seq) + '_' + Date.now().toString(36);
    const isWin = process.platform === 'win32';
    const shell = opts.shell || (isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/bash');
    const cwd = opts.cwd || config.defaultProject || process.cwd();

    // Linux/macOS 用 script 创建 pty；Windows 直接使用 cmd 的标准输入输出管道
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
    proc.stdout.on('data', chunk => {
      try { safeSend(ws, { type: 'term_out', id, data: chunk.toString('utf8') }); } catch {}
    });
    proc.stderr.on('data', chunk => {
      try { safeSend(ws, { type: 'term_out', id, data: chunk.toString('utf8') }); } catch {}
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