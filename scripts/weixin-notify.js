#!/usr/bin/env node
// ============================================================
// 独立微信通知器 —— 不依赖 shell 进程里的会话映射
// ------------------------------------------------------------
// 为什么需要它：`apps/shell/src/index.js:202` 的 mirror → notifyPeer 链路只在
// 通道进程活着、且 convId 能对上 ssh 进程内存里的 sessions 时才生效。而"任务
// 跑完了通知一声"这件事，经常发生在通道重启之后 / 另一个进程里。
//
// 用法：
//   node scripts/weixin-notify.js "正文"
//   echo "正文" | node scripts/weixin-notify.js          # 从 stdin 读
//   node scripts/weixin-notify.js --to <peer_id> "正文"   # 指定收件人
//   node scripts/weixin-notify.js --dry "正文"           # 只读凭据，不发送
//
// 凭据与收件人来自：
//   data/channels/weixin.json          令牌（tools/weixin-login.py 扫码写入）
//   data/channels/weixin-sessions.json 最近聊过的 peer（peer -> convId）
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const CRED = path.join(ROOT, 'data/channels/weixin.json');
const SESS = path.join(ROOT, 'data/channels/weixin-sessions.json');
const EP_SEND = 'ilink/bot/sendmessage';
const BASE_INFO = { channel_version: '2.2.0' };

function readJson(p, dflt) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dflt; }
}

// 微信客户端只渲染纯文本：去掉 markdown 记号，保留可读结构
function toPlain(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[^\n]*\n?/g, '').trim())
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2')
    .trim();
}

async function main() {
  const argv = process.argv.slice(2);
  let to = null;
  let dry = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--to') { to = argv[++i]; }
    else if (argv[i] === '--dry') { dry = true; }
    else rest.push(argv[i]);
  }

  let text = rest.join(' ').trim();
  if (!text && !process.stdin.isTTY) {
    text = fs.readFileSync(0, 'utf8').trim();
  }
  if (!text) {
    console.error('用法: node scripts/weixin-notify.js [--to peer] [--dry] "正文"');
    process.exit(2);
  }
  const body = toPlain(text).slice(0, 3500);

  const creds = readJson(CRED, null);
  if (!creds || !creds.token) {
    console.error('没有微信凭据：' + CRED + '（先跑 tools/weixin-login.py 扫码）');
    process.exit(3);
  }
  if (!to) {
    const sessions = readJson(SESS, {}) || {};
    to = Object.keys(sessions)[0];
  }
  if (!to) {
    console.error('不知道发给谁：weixin-sessions.json 为空，用 --to 指定 peer');
    process.exit(4);
  }

  if (dry) {
    console.log('凭据 account=' + (creds.account_id || '?') + ' base=' + creds.base_url);
    console.log('收件人 ' + to);
    console.log('正文 ' + body.length + ' 字：\n' + body.slice(0, 200));
    return;
  }

  const uin = Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
  const payload = {
    msg: {
      from_user_id: '',
      to_user_id: to,
      client_id: 'nova-notify-' + crypto.randomBytes(8).toString('hex'),
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: body } }],
    },
    base_info: BASE_INFO,
  };
  const raw = JSON.stringify(payload);
  const url = creds.base_url.replace(/\/$/, '') + '/' + EP_SEND;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        Authorization: 'Bearer ' + creds.token,
        'X-WECHAT-UIN': uin,
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': String((2 << 16) | (2 << 8)),
      },
      body: raw,
      signal: ctl.signal,
    });
    const txt = await r.text();
    if (!r.ok) {
      console.error('发送失败 HTTP ' + r.status + ' ' + txt.slice(0, 200));
      process.exit(5);
    }
    let parsed = {};
    try { parsed = txt ? JSON.parse(txt) : {}; } catch { /* 非 JSON 也当成功 */ }
    if (process.env.NOVA_WEIXIN_DEBUG === '1') {
      console.error('HTTP ' + r.status + ' raw=' + txt.slice(0, 300));
    }
    const ret = parsed.ret !== undefined ? parsed.ret : (parsed.errcode !== undefined ? parsed.errcode : null);
    const mid = parsed.message_id !== undefined ? parsed.message_id : '?';
    console.log(
      '已发送 ' + body.length + ' 字 → ' + to + ' message_id=' + mid +
      (ret === null ? '' : ' ret=' + ret)
    );
  } finally {
    clearTimeout(timer);
  }
}

main().catch((e) => { console.error('异常：' + e.message); process.exit(1); });
