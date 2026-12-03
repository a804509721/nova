// ============================================================
// Nova — 短信验证码登录（只给一个写死的手机号用）
// ------------------------------------------------------------
// 设计取舍：
// - 不引 npm 包：腾讯云 TC3 / 阿里云 RPC 签名都用内置 crypto+https 手写，
//   少一个依赖就少一处升级/审计负担。
// - 没配密钥自动降级 console：验证码打服务器日志，链路照样能跑通，
//   配好密钥后重启即真发，不用改代码。
// - 验证码只存内存：重启即失效，个人工具不需要持久化；限流防爆破。
// - 校验通过返回主令牌：这套系统的所有鉴权点都认 config.authToken，
//   签第二种令牌要改 http/ws/gateway 三处，个人用不值得。验证码本身
//   就是"证明是本人"的凭证（手机号写死 + 60s 有效 + 错 5 次锁 15 分钟）。
// ============================================================
const crypto = require('crypto');
const https = require('https');

const CODE_TTL_MS = 5 * 60 * 1000;      // 验证码 5 分钟有效
const RESEND_MS = 60 * 1000;            // 60 秒才能重发
const MAX_SEND_PER_WINDOW = 3;          // 10 分钟内最多发 3 次
const SEND_WINDOW_MS = 10 * 60 * 1000;
const MAX_VERIFY_FAILS = 5;             // 连错 5 次锁 15 分钟
const LOCK_MS = 15 * 60 * 1000;

function maskPhone(p) {
  const s = String(p || '');
  return s.length >= 7 ? s.slice(0, 3) + '****' + s.slice(-4) : (s ? '****' : '');
}

function now() { return Date.now(); }

/** 读密钥：优先内存表（不注入 process.env，子壳进程读不到），再回落 process.env。 */
function secret(config, key) {
  const a = config.envSecrets && config.envSecrets[key];
  if (a) return String(a);
  return String(process.env[key] || '');
}

/** 腾讯 TC3-HMAC-SHA256 签名，POST JSON 到 sms.tencentcloudapi.com。 */
function tencentSms(cfg, creds, phone, code) {
  const host = 'sms.tencentcloudapi.com';
  const service = 'sms';
  const region = creds.region || 'ap-guangzhou';
  const version = '2021-01-11';
  const action = 'SendSms';
  const ts = Math.floor(Date.now() / 1000);
  const date = new Date(ts * 1000).toISOString().slice(0, 10);

  const payloadObj = {
    SmsSdkAppId: String(creds.appId || ''),
    SignName: String(creds.sign || ''),
    TemplateID: String(creds.template || ''),
    PhoneNumberSet: ['+86' + phone],
    TemplateParamSet: [code],
  };
  const payload = JSON.stringify(payloadObj);

  const canonicalHeaders = 'content-type:application/json; charset=utf-8\nhost:' + host + '\n';
  const signedHeaders = 'content-type;host';
  const hashedPayload = crypto.createHash('sha256').update(payload).digest('hex');
  const canonicalRequest = [
    'POST', '/', '', canonicalHeaders, signedHeaders, hashedPayload,
  ].join('\n');
  const credentialScope = date + '/' + service + '/tc3_request';
  const stringToSign = [
    'TC3-HMAC-SHA256', String(ts), credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
  // TC3 派生密钥用 SecretKey（不是 SecretId），这是官方文档的写法
  const kDate = hmac(Buffer.from('TC3' + creds.secretKey, 'utf8'), date);
  const kService = hmac(kDate, service);
  const kSigning = hmac(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const auth = 'TC3-HMAC-SHA256 Credential=' + creds.secretId + '/' + credentialScope +
    ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;

  return postJson(host, '/', {
    Authorization: auth,
    'Content-Type': 'application/json; charset=utf-8',
    Host: host,
    'X-TC-Action': action,
    'X-TC-Timestamp': String(ts),
    'X-TC-Version': version,
    'X-TC-Region': region,
  }, payload).then(body => {
    const j = typeof body === 'string' ? JSON.parse(body) : body;
    const resp = j && j.Response;
    if (resp && resp.Error) return { ok: false, error: resp.Error.Message || resp.Error.Code };
    return { ok: true };
  });
}

/** 阿里云 RPC 签名（HMAC-SHA1），POST 表单到 dysmsapi.aliyuncs.com。 */
function aliyunSms(cfg, creds, phone, code) {
  const host = 'dysmsapi.aliyuncs.com';
  const params = {
    Action: 'SendSms',
    Version: '2017-05-25',
    RegionId: creds.region || 'cn-hangzhou',
    PhoneNumbers: phone,
    SignName: String(creds.sign || ''),
    TemplateCode: String(creds.template || ''),
    TemplateParam: JSON.stringify({ code }),
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomBytes(8).toString('hex'),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    AccessKeyId: String(creds.accessKeyId || ''),
    Format: 'JSON',
  };
  const percentEncode = (s) => encodeURIComponent(String(s))
    .replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28')
    .replace(/\)/g, '%29').replace(/\*/g, '%2A');
  const canonical = Object.keys(params).sort()
    .map(k => percentEncode(k) + '=' + percentEncode(params[k])).join('&');
  const stringToSign = 'POST&' + percentEncode('/') + '&' + percentEncode(canonical);
  const sig = crypto.createHmac('sha1', creds.accessKeySecret + '&')
    .update(stringToSign).digest('base64');
  const form = canonical + '&Signature=' + percentEncode(sig);

  return postJson(host, '/', {
    'Content-Type': 'application/x-www-form-urlencoded',
    Host: host,
  }, form).then(body => {
    const j = typeof body === 'string' ? JSON.parse(body) : body;
    if (j && j.Code && j.Code !== 'OK') return { ok: false, error: j.Message || j.Code };
    return { ok: true };
  });
}

function postJson(host, pathname, headers, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host, path: pathname, method: 'POST', headers, timeout: 8000 }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; if (buf.length > 1e6) req.destroy(); });
      res.on('end', () => resolve(buf));
    });
    req.on('timeout', () => req.destroy(new Error('短信网关超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

module.exports = function createSmsAuth({ config, logger }) {
  const log = logger || console;
  const phone = String(config.loginPhone || config.envSecrets && config.envSecrets.NOVA_LOGIN_PHONE || '').trim();
  const provider = String(config.smsProvider || process.env.NOVA_SMS_PROVIDER || 'console').toLowerCase();
  const codes = new Map();     // phone -> { code, expiresAt, sentAt, fails, sendTimes: [] }
  let lockedUntil = 0;

  const enabled = () => !!phone;

  function publicConfig() {
    return {
      enabled: enabled(),
      phoneMasked: maskPhone(phone),
      mode: provider,                       // console 模式下前端提示"验证码见服务器日志"
      realSms: provider === 'tencent' || provider === 'aliyun',
    };
  }

  async function sendCode() {
    if (!enabled()) return { ok: false, error: '未配置登录手机号' };
    const t = now();
    if (t < lockedUntil) {
      return { ok: false, error: '尝试次数过多，请 ' + Math.ceil((lockedUntil - t) / 60000) + ' 分钟后再试' };
    }
    let rec = codes.get(phone) || { fails: 0, sendTimes: [] };
    if (rec.sentAt && t - rec.sentAt < RESEND_MS) {
      return { ok: false, error: '请 ' + Math.ceil((RESEND_MS - (t - rec.sentAt)) / 1000) + ' 秒后重发' };
    }
    rec.sendTimes = (rec.sendTimes || []).filter(x => t - x < SEND_WINDOW_MS);
    if (rec.sendTimes.length >= MAX_SEND_PER_WINDOW) {
      return { ok: false, error: '发送过于频繁，10 分钟后再试' };
    }

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    let sent;
    try {
      if (provider === 'tencent') {
        sent = await tencentSms(config, {
          secretId: secret(config, 'TENCENT_SMS_SECRET_ID') || secret(config, 'NOVA_SMS_SECRET_ID'),
          secretKey: secret(config, 'TENCENT_SMS_SECRET_KEY') || secret(config, 'NOVA_SMS_SECRET_KEY'),
          appId: secret(config, 'TENCENT_SMS_APP_ID') || secret(config, 'NOVA_SMS_APP_ID'),
          sign: secret(config, 'SMS_SIGN_NAME'),
          template: secret(config, 'TENCENT_SMS_TEMPLATE_ID') || secret(config, 'NOVA_SMS_TEMPLATE_ID'),
          region: secret(config, 'TENCENT_SMS_REGION'),
        }, phone, code);
      } else if (provider === 'aliyun') {
        sent = await aliyunSms(config, {
          accessKeyId: secret(config, 'ALIYUN_SMS_ACCESS_KEY_ID') || secret(config, 'NOVA_SMS_ACCESS_KEY_ID'),
          accessKeySecret: secret(config, 'ALIYUN_SMS_ACCESS_KEY_SECRET') || secret(config, 'NOVA_SMS_ACCESS_KEY_SECRET'),
          sign: secret(config, 'SMS_SIGN_NAME'),
          template: secret(config, 'ALIYUN_SMS_TEMPLATE_CODE') || secret(config, 'NOVA_SMS_TEMPLATE_ID'),
          region: secret(config, 'ALIYUN_SMS_REGION'),
        }, phone, code);
      } else {
        log.warn ? log.warn('[sms-auth] console 模式验证码 ' + code + ' → ' + maskPhone(phone)) :
          console.warn('[sms-auth] console 模式验证码 ' + code + ' → ' + maskPhone(phone));
        sent = { ok: true };
      }
    } catch (e) {
      return { ok: false, error: '短信发送失败：' + (e && e.message || e) };
    }
    if (!sent.ok) return { ok: false, error: sent.error || '短信发送失败' };

    rec.code = code;
    rec.sentAt = t;
    rec.expiresAt = t + CODE_TTL_MS;
    rec.fails = 0;
    rec.sendTimes.push(t);
    codes.set(phone, rec);
    return { ok: true, masked: maskPhone(phone), ttl: 60 };
  }

  function verify(input) {
    if (!enabled()) return { ok: false, error: '未配置登录手机号' };
    const t = now();
    if (t < lockedUntil) return { ok: false, error: '已锁定，请稍后再试' };
    const rec = codes.get(phone);
    if (!rec || !rec.code) return { ok: false, error: '请先获取验证码' };
    if (t > rec.expiresAt) {
      codes.delete(phone);
      return { ok: false, error: '验证码已过期，请重新获取' };
    }
    const given = String(input || '').trim();
    if (!/^\d{6}$/.test(given) || given !== rec.code) {
      rec.fails = (rec.fails || 0) + 1;
      if (rec.fails >= MAX_VERIFY_FAILS) {
        lockedUntil = t + LOCK_MS;
        codes.delete(phone);
        return { ok: false, error: '错误次数过多，已锁定 15 分钟' };
      }
      return { ok: false, error: '验证码不对，还剩 ' + (MAX_VERIFY_FAILS - rec.fails) + ' 次机会' };
    }
    codes.delete(phone);                   // 一次性，用完即焚
    return { ok: true, token: config.authToken };
  }

  return { enabled, publicConfig, sendCode, verify, maskPhone, _debug: { codes, get lockedUntil() { return lockedUntil; } } };
};
