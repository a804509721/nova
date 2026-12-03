// ============================================================
// Nova — 极简 SMTP 发信（零 npm 依赖，只用 net/tls）
// ------------------------------------------------------------
// 只服务于验证码登录：一封纯文本邮件，一个收件人，一个发件人。
// 不做附件、HTML、群发、连接池——那些是 nodemailer 的活，个人工具用不上。
// 支持：465 隐式 TLS、587/25 STARTTLS（服务端支持才升级）、AUTH PLAIN/LOGIN。
// ============================================================
const net = require('net');
const tls = require('tls');

const TIMEOUT_MS = 10000;

/** 多行头部编码：=?UTF-8?B?...?= */
function encodeHeader(s) {
  return '=?UTF-8?B?' + Buffer.from(String(s || ''), 'utf8').toString('base64') + '?=';
}

/**
 * 发送一封纯文本邮件。
 * @param {{host,port,secure,user,pass,from,to,subject,text}} o
 * @returns {Promise<{ok:true}>} 失败时 reject(Error)
 */
function sendMail(o) {
  const host = String(o.host || '').trim();
  const port = Number(o.port) || (o.secure ? 465 : 587);
  const user = String(o.user || '').trim();
  const pass = String(o.pass || '').trim();
  const from = String(o.from || user).trim();
  const to = String(o.to || '').trim();
  if (!host) return Promise.reject(new Error('未配置 SMTP 服务器'));
  if (!user || !pass) return Promise.reject(new Error('未配置 SMTP 账号或授权码'));
  if (!to) return Promise.reject(new Error('未配置收件邮箱'));

  return new Promise((resolve, reject) => {
    let socket = null;
    let done = false;
    let pending = '';       // 未消费的响应行
    let lineBuf = '';
    let waiter = null;      // 等待下一行/完整回复的回调
    let replies = [];       // 当前一条命令收集到的回复行
    let greeting = true;

    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket && socket.destroy(); } catch {}
      if (waiter) { const w = waiter; waiter = null; w(err); }
      if (err) reject(err); else resolve({ ok: true });
    };

    // 逐行解析。一条命令的回复可能跨多行（250-...\r\n250 ...\r\n），
    // 以「四个码 + 空格」的那行为结束标志。
    const onData = (chunk) => {
      lineBuf += chunk.toString('utf8');
      let idx;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const raw = lineBuf.slice(0, idx).replace(/\r$/, '');
        lineBuf = lineBuf.slice(idx + 1);
        if (waiter) {
          const w = waiter; waiter = null;
          w(null, raw);
        } else {
          pending += raw + '\n';
        }
      }
    };

    const nextLine = () => new Promise((res, rej) => {
      const p = pending.indexOf('\n');
      if (p >= 0) { const line = pending.slice(0, p); pending = pending.slice(p + 1); return res(line); }
      waiter = (err, line) => err ? rej(err) : res(line);
    });

    const reply = () => new Promise(async (res, rej) => {
      replies = [];
      try {
        for (;;) {
          const line = await nextLine();
          replies.push(line);
          if (line.length < 4 || line[3] === ' ') break;   // 末行 250 xxx
        }
        res(replies);
      } catch (e) { rej(e); }
    });

    const send = (line) => new Promise((res, rej) => {
      if (!socket || socket.destroyed) return rej(new Error('SMTP 连接已断开'));
      socket.write(line + '\r\n', (e) => e ? rej(e) : res());
    });

    const expect = async (cmd, codes) => {
      if (cmd) await send(cmd);
      const r = await reply();
      const code = r[r.length - 1].slice(0, 3);
      if (!codes.includes(code)) throw new Error('SMTP ' + (cmd ? cmd.split(' ')[0] : 'handshake') + ' 失败：' + r[r.length - 1]);
      return r;
    };

    const timer = setTimeout(() => finish(new Error('SMTP 连接超时')), TIMEOUT_MS);

    const handshake = async (sock) => {
      socket = sock;
      socket.setEncoding('utf8');
      socket.on('data', onData);
      socket.on('error', (e) => finish(e));
      socket.on('close', () => { if (!done) finish(new Error('SMTP 连接被关闭')); });

      if (greeting) { await expect(null, ['220']); greeting = false; }
      const ehlo = await expect('EHLO nova.local', ['250']);
      const ext = ehlo.join('\n').toUpperCase();

      // STARTTLS：明文连上来后服务端明确支持才升级
      if (!o.secure && /\bSTARTTLS\b/.test(ext)) {
        await expect('STARTTLS', ['220']);
        socket.removeListener('data', onData);
        const plain = socket;
        socket = tls.connect({ socket: plain, servername: host, rejectUnauthorized: true });
        socket.on('data', onData);
        socket.on('error', (e) => finish(e));
        socket.on('close', () => { if (!done) finish(new Error('SMTP 连接被关闭')); });
        await new Promise((res, rej) => {
          socket.once('secureConnect', res);
          socket.once('error', rej);
        });
        await expect('EHLO nova.local', ['250']);
      }

      // AUTH PLAIN 优先，不支持再退 LOGIN
      if (/\bAUTH\b/.test(ext)) {
        const authLine = ehlo.find(l => /^250[- ]AUTH\b/i.test(l)) || '250 AUTH PLAIN LOGIN';
        if (/PLAIN/i.test(authLine)) {
          const token = Buffer.from('\0' + user + '\0' + pass, 'utf8').toString('base64');
          await expect('AUTH PLAIN ' + token, ['235']);
        } else if (/LOGIN/i.test(authLine)) {
          await expect('AUTH LOGIN', ['334']);
          await expect(Buffer.from(user, 'utf8').toString('base64'), ['334']);
          await expect(Buffer.from(pass, 'utf8').toString('base64'), ['235']);
        }
      }

      await expect('MAIL FROM:<' + from + '>', ['250']);
      await expect('RCPT TO:<' + to + '>', ['250', '251']);
      await expect('DATA', ['354']);

      const subject = encodeHeader(o.subject || '(no subject)');
      const body = String(o.text || '').replace(/\r?\n/g, '\r\n');
      // 点开头的行要转义（SMTP 数据终止符是单独的 "."）
      const safeBody = body.replace(/^\./gm, '..');
      const mail = [
        'From: ' + from,
        'To: ' + to,
        'Subject: ' + subject,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        safeBody,
        '.',
      ].join('\r\n');
      await send(mail);
      await expect(null, ['250']);
      try { await send('QUIT'); } catch {}
      finish(null);
    };

    try {
      const p = o.secure
        ? handshake(tls.connect({ host, port, servername: host, rejectUnauthorized: true }))
        : handshake(net.connect({ host, port }));
      p.catch(finish);
    } catch (e) { finish(e); }
  });
}

module.exports = { sendMail, encodeHeader };
