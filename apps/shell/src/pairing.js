// ============================================================
// Nova — 手机配对
//
// 现状：前端令牌只在 loopback 请求时注入页面（src/index.js:66），
// 手机从局域网打开拿到的是空令牌 —— 所以手机"能打开但什么都点不动"。
//
// 配对做的事：桌面生成 6 位一次性代码（5 分钟有效），
// 手机在 /m.html 输入代码换一个**独立设备令牌**，写进 localStorage。
// 设备令牌可单独吊销，泄露一个不影响其它设备。
// ============================================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 去掉 I/O/0/1
const CODE_LEN = 6;
const TTL_MS = 5 * 60 * 1000;
const MAX_TRIES = 5;
const MAX_DEVICES = 20;
const MAX_CLAIMS_PER_IP = 20;         // 同一 IP 5 分钟内的领取尝试上限（防爆破 6 位码）
const IP_WINDOW_MS = 5 * 60 * 1000;

function randCode() {
  const b = crypto.randomBytes(CODE_LEN);
  let out = '';
  for (let i = 0; i < CODE_LEN; i++) out += ALPHABET[b[i] % ALPHABET.length];
  return out;
}

function createPairing({ dataDir, now = () => Date.now(), ttlMs = TTL_MS }) {
  const file = path.join(dataDir, 'devices.json');
  const codes = new Map();       // code -> { expiresAt, tries }
  let devices = [];              // { id, token, name, ua, ip, createdAt, lastSeen, revoked }
  const ipTries = new Map();     // ip -> { count, since }
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      devices = Array.isArray(raw.devices) ? raw.devices : [];
    } catch { devices = []; }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ devices }, null, 2), { mode: 0o600 });
      // 已有文件时 writeFile 不会改权限，显式补一次
      try { fs.chmodSync(file, 0o600); } catch {}
    } catch (e) { console.log('[pair] 保存设备失败:', e.message); }
  }

  function prune() {
    const t = now();
    for (const [code, v] of codes) if (v.expiresAt <= t) codes.delete(code);
  }

  // 桌面端：生成一次性代码
  function create() {
    load();
    prune();
    let code = randCode();
    let guard = 0;
    while (codes.has(code) && guard++ < 50) code = randCode();
    const expiresAt = now() + ttlMs;
    codes.set(code, { expiresAt, tries: 0 });
    return { code, expiresAt, expiresInMs: ttlMs, digits: CODE_LEN };
  }

  // 同一 IP 短时间狂试 = 爆破，直接挡掉；别让它把有效的码也试没
  function ipBlocked(ip) {
    const key = String(ip || 'unknown');
    const rec = ipTries.get(key);
    if (!rec) return false;
    if (now() - rec.since > IP_WINDOW_MS) { ipTries.delete(key); return false; }
    return rec.count >= MAX_CLAIMS_PER_IP;
  }

  function noteIp(ip) {
    const key = String(ip || 'unknown');
    const rec = ipTries.get(key);
    if (!rec || now() - rec.since > IP_WINDOW_MS) ipTries.set(key, { count: 1, since: now() });
    else rec.count++;
  }

  // 手机端：用代码换设备令牌（一次性；同一码 5 次、同一 IP 20 次上限）
  function claim(code, meta = {}) {
    load();
    prune();
    if (ipBlocked(meta.ip)) return { ok: false, error: '尝试次数过多，请稍后再试' };
    noteIp(meta.ip);
    const key = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const rec = codes.get(key);
    if (!rec) return { ok: false, error: '配对码无效或已过期，请在电脑上重新生成' };
    if (rec.expiresAt <= now()) { codes.delete(key); return { ok: false, error: '配对码已过期，请重新生成' }; }
    // 先判后加：原来先 ++ 再比 >MAX，实际放行了 6 次
    if (rec.tries >= MAX_TRIES) { codes.delete(key); return { ok: false, error: '尝试次数过多，请重新生成配对码' }; }
    rec.tries++;
    if (devices.filter(d => !d.revoked).length >= MAX_DEVICES) {
      return { ok: false, error: `设备数已达上限（${MAX_DEVICES}），先在电脑上吊销一个` };
    }

    const token = crypto.randomBytes(24).toString('hex');
    const device = {
      id: crypto.randomBytes(6).toString('hex'),
      token,
      name: String(meta.name || meta.ua || '手机').slice(0, 60),
      ua: String(meta.ua || '').slice(0, 200),
      ip: String(meta.ip || '').slice(0, 60),
      createdAt: now(),
      lastSeen: now(),
      revoked: false,
    };
    devices.push(device);
    save();
    codes.delete(key);              // 一次性
    return { ok: true, token, deviceId: device.id, name: device.name };
  }

  // 鉴权用：设备令牌是否有效
  function verify(token) {
    load();
    if (!token) return null;
    const d = devices.find(x => x.token === token && !x.revoked);
    if (!d) return null;
    const t = now();
    // 原来只改内存不落盘，lastSeen 永远停在配对那一刻；这里按 60s 节流回写
    if (!d.lastSeen || t - d.lastSeen > 60000) { d.lastSeen = t; save(); }
    return d;
  }

  function list() {
    load();
    return devices.map(d => ({
      id: d.id, name: d.name, ip: d.ip, ua: d.ua,
      createdAt: d.createdAt, lastSeen: d.lastSeen, revoked: !!d.revoked,
      tokenMasked: d.token.slice(0, 4) + '…' + d.token.slice(-4),
    }));
  }

  function revoke(id) {
    load();
    const d = devices.find(x => x.id === id || x.token === id);
    if (!d) return { ok: false, error: '设备不存在' };
    d.revoked = true;
    save();
    return { ok: true, id: d.id };
  }

  function activeCodes() {
    prune();
    return [...codes.entries()].map(([code, v]) => ({ code, expiresAt: v.expiresAt }));
  }

  return { create, claim, verify, list, revoke, activeCodes, _file: file };
}

module.exports = { createPairing, randCode, CODE_LEN, TTL_MS, MAX_TRIES, MAX_DEVICES, MAX_CLAIMS_PER_IP, IP_WINDOW_MS };