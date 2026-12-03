// ============================================================
// Nova — 邮箱验证码登录（只给一个写死的邮箱用）
// ------------------------------------------------------------
// 和 sms-auth.js 同一套限流状态机，只是把发信通道换成 SMTP：
// - 不引 npm 包：SMTP 握手写在本仓库 smtp-send.js，只用 net/tls。
// - 没配 SMTP 自动降级 console：验证码打服务器日志，链路照样能跑通，
//   配好 QQ/163/Gmail 的 SMTP 授权码后重启即真发，不用改代码。
// - 验证码只存内存：重启即失效，个人工具不需要持久化；限流防爆破。
// - 校验通过返回主令牌：理由同 sms-auth（写死的收件人 + 一次性验证码
//   就是"证明是本人"的凭证，签第二种令牌要改 http/ws/gateway 三处）。
// ============================================================
const crypto = require('crypto');
const { sendMail } = require('./smtp-send');

const CODE_TTL_MS = 5 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_SEND_PER_WINDOW = 3;
const SEND_WINDOW_MS = 10 * 60 * 1000;
const MAX_VERIFY_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

function maskEmail(e) {
  const s = String(e || '').trim();
  const at = s.indexOf('@');
  if (at < 2) return s ? '***' : '';
  const name = s.slice(0, at);
  const head = name.slice(0, 1);
  return head + '***' + s.slice(at);
}

function now() { return Date.now(); }

/** 读密钥：优先内存表（不注入 process.env，子壳进程读不到），再回落 process.env。 */
function secret(config, key) {
  const a = config.envSecrets && config.envSecrets[key];
  if (a) return String(a);
  return String(process.env[key] || '');
}

module.exports = function createEmailAuth({ config, logger }) {
  const log = logger || console;
  const email = String(config.loginEmail || config.envSecrets && config.envSecrets.NOVA_LOGIN_EMAIL || '').trim();
  const provider = String(config.mailProvider || process.env.NOVA_MAIL_PROVIDER || 'console').toLowerCase();
  const codes = new Map();     // email -> { code, expiresAt, sentAt, fails, sendTimes: [] }
  let lockedUntil = 0;

  const enabled = () => !!email && /.+@.+\..+/.test(email);

  function publicConfig() {
    return {
      enabled: enabled(),
      emailMasked: maskEmail(email),
      phoneMasked: maskEmail(email),   // 兼容旧前端；新登录页读 emailMasked
      mode: provider,
      realMail: provider === 'smtp',
      realSms: provider === 'smtp',    // 同上
    };
  }

  async function sendCode() {
    if (!enabled()) return { ok: false, error: '未配置登录邮箱' };
    const t = now();
    if (t < lockedUntil) {
      return { ok: false, error: '尝试次数过多，请 ' + Math.ceil((lockedUntil - t) / 60000) + ' 分钟后再试' };
    }
    let rec = codes.get(email) || { fails: 0, sendTimes: [] };
    if (rec.sentAt && t - rec.sentAt < RESEND_MS) {
      return { ok: false, error: '请 ' + Math.ceil((RESEND_MS - (t - rec.sentAt)) / 1000) + ' 秒后重发' };
    }
    rec.sendTimes = (rec.sendTimes || []).filter(x => t - x < SEND_WINDOW_MS);
    if (rec.sendTimes.length >= MAX_SEND_PER_WINDOW) {
      return { ok: false, error: '发送过于频繁，10 分钟后再试' };
    }

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    try {
      if (provider === 'smtp') {
        const host = secret(config, 'NOVA_SMTP_HOST');
        const user = secret(config, 'NOVA_SMTP_USER');
        const pass = secret(config, 'NOVA_SMTP_PASS');
        if (!host || !user || !pass) throw new Error('SMTP 未配置完整（HOST / USER / PASS）');
        await sendMail({
          host,
          port: Number(secret(config, 'NOVA_SMTP_PORT')) || (secret(config, 'NOVA_SMTP_SECURE') === '0' ? 587 : 465),
          secure: secret(config, 'NOVA_SMTP_SECURE') !== '0',
          user, pass,
          from: secret(config, 'NOVA_SMTP_FROM') || user,
          to: email,
          subject: 'Nova 登录验证码',
          text: '你的 Nova 登录验证码是：' + code + '\n\n5 分钟内有效，请勿转发给任何人。\n如果不是你本人在操作，可以忽略这封邮件。',
        });
      } else {
        const line = '[email-auth] console 模式验证码 ' + code + ' → ' + maskEmail(email);
        log.warn ? log.warn(line) : console.warn(line);
      }
    } catch (e) {
      return { ok: false, error: '邮件发送失败：' + (e && e.message || e) };
    }

    rec.code = code;
    rec.sentAt = t;
    rec.expiresAt = t + CODE_TTL_MS;
    rec.fails = 0;
    rec.sendTimes.push(t);
    codes.set(email, rec);
    return { ok: true, masked: maskEmail(email), ttl: 60 };
  }

  function verify(input) {
    if (!enabled()) return { ok: false, error: '未配置登录邮箱' };
    const t = now();
    if (t < lockedUntil) return { ok: false, error: '已锁定，请稍后再试' };
    const rec = codes.get(email);
    if (!rec || !rec.code) return { ok: false, error: '请先获取验证码' };
    if (t > rec.expiresAt) {
      codes.delete(email);
      return { ok: false, error: '验证码已过期，请重新获取' };
    }
    const given = String(input || '').trim();
    if (!/^\d{6}$/.test(given) || given !== rec.code) {
      rec.fails = (rec.fails || 0) + 1;
      if (rec.fails >= MAX_VERIFY_FAILS) {
        lockedUntil = t + LOCK_MS;
        codes.delete(email);
        return { ok: false, error: '错误次数过多，已锁定 15 分钟' };
      }
      return { ok: false, error: '验证码不对，还剩 ' + (MAX_VERIFY_FAILS - rec.fails) + ' 次机会' };
    }
    codes.delete(email);                   // 一次性，用完即焚
    return { ok: true, token: config.authToken };
  }

  return { enabled, publicConfig, sendCode, verify, maskEmail, _debug: { codes, get lockedUntil() { return lockedUntil; } } };
};
