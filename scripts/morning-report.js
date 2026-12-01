#!/usr/bin/env node
// ============================================================
// Nova 服务器晨报 —— 每天 08:00 推到微信
// ------------------------------------------------------------
// 设计取舍：
//   - 独立脚本，不依赖外壳进程活着：外壳挂了照样能报（甚至更要报）；
//   - 只用 execSync 跑现成命令（uptime/free/df/ps/docker/systemctl），不引依赖；
//   - 文案是纯文本：微信不渲染 markdown（weixin.js 里的实测结论）；
//   - 任何一项采集失败只写「取不到」，不整份跳过。
//
// 用法： node scripts/morning-report.js [--dry]    --dry 只打印不发
// ============================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const CRED = path.join(DATA, 'channels', 'weixin.json');
const SESSIONS = path.join(DATA, 'channels', 'weixin-sessions.json');
const DRY = process.argv.includes('--dry');

const EP_SEND = 'ilink/bot/sendmessage';
const BASE_INFO = { channel_version: '2.2.0' };

function sh(cmd, dflt) {
  try { return execSync(cmd, { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return dflt; }
}
function mb(bytes) { return (bytes / 1024 / 1024).toFixed(1); }

/* ---------------- 采集 ---------------- */

function collect() {
  const out = {};

  // 运行时长 / 负载
  // 自己算中文时长：`uptime -p` 跟随 locale，出英文
  const upSec = Number(sh("cut -d. -f1 /proc/uptime", '0')) || 0;
  if (upSec) {
    const d = Math.floor(upSec / 86400), h = Math.floor((upSec % 86400) / 3600);
    out.uptime = (d ? d + ' 天 ' : '') + h + ' 小时';
  } else out.uptime = '取不到';
  const load = (fs.readFileSync('/proc/loadavg', 'utf8') || '').split(' ').slice(0, 3).join(' / ');
  out.load = load || '取不到';

  // 内存
  const mem = sh("free -m | awk '/Mem:/{print $2, $3, $7}'", '');
  if (mem) {
    const [total, used, avail] = mem.split(' ').map(Number);
    out.mem = `${used}/${total}M（${Math.round((used / total) * 100)}%，可用 ${avail}M）`;
  } else out.mem = '取不到';

  // 磁盘（根分区）
  const dsk = sh("df -h / | awk 'NR==2{print $2, $3, $5}'", '');
  if (dsk) { const [size, used, pct] = dsk.split(' '); out.disk = `${used}/${size}（${pct}）`; }
  else out.disk = '取不到';

  // 服务
  const novaActive = sh('systemctl is-active nova 2>/dev/null || systemctl is-active nova-shell 2>/dev/null', 'unknown');
  out.nova = novaActive === 'active' ? 'active' : novaActive;
  const shellPid = sh("ss -ltnp 2>/dev/null | grep -oE ':53988.*pid=[0-9]+' | grep -oE 'pid=[0-9]+' | cut -d= -f2 | head -1", '');
  if (shellPid) {
    const et = sh(`ps -o etime= -p ${shellPid}`, '').trim();
    out.shell = `pid ${shellPid} 已跑 ${et || '?'}`;
  } else out.shell = '未监听 53988';

  // 公网可达性（3 秒超时，别拖慢整份报告）
  out.public = sh("curl -s -m 3 -o /dev/null -w '%{http_code}' https://nova.corepu.com/ 2>/dev/null", '000');
  // 网关/执行器健康
  out.kernel = sh("curl -s -m 3 http://127.0.0.1:53988/api/health 2>/dev/null | head -c 40", '');

  // 容器
  const dps = sh("docker ps --format '{{.Names}}:{{.State}}' 2>/dev/null", '');
  out.docker = dps ? dps.split('\n').map((s) => s.replace(':', ' ')).join(' · ') : '取不到（无权限或未装）';

  // 进程 top3（按 CPU）
  const ps = sh("ps -eo comm,pcpu --sort=-pcpu --no-headers | head -3 | awk '{printf \"%s %s%%  \", $1, $2}'", '');
  out.top = ps || '取不到';

  // 代码
  const branch = sh(`git -C ${ROOT} rev-parse --abbrev-ref HEAD`, '?');
  const dirty = sh(`git -C ${ROOT} status --porcelain | wc -l`, '?');
  const ahead = sh(`git -C ${ROOT} log --oneline @{u}..HEAD 2>/dev/null | wc -l`, '0');
  out.git = `${branch} · 未提交 ${dirty} 个 · 待推送 ${ahead}`;

  // 日志报错（近 24h 关键字）
  const logPath = path.join(ROOT, 'service.log');
  let errs = 0;
  try {
    const st = fs.statSync(logPath);
    const tailBytes = Math.min(st.size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(tailBytes);
    const fd = fs.openSync(logPath, 'r');
    fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
    fs.closeSync(fd);
    errs = (buf.toString('utf8').match(/发送失败|run 失败|处理入站出错|Uncaught|ECONNREFUSED|EADDRINUSE/g) || []).length;
    out.errs = `${errs} 条（末尾 ${(tailBytes / 1024 / 1024).toFixed(0)}MB 内）`;
  } catch { out.errs = '无日志'; }

  // 用量/成本（当日）
  let calls = 0, cost = 0;
  try {
    const lines = fs.readFileSync(path.join(DATA, 'gateway-usage.jsonl'), 'utf8').trim().split('\n');
    const since = Date.now() - 86400000;
    for (const l of lines) {
      let e; try { e = JSON.parse(l); } catch { continue; }
      const at = e.at || e.ts || 0;
      const t = at > 1e12 ? at : at * 1000;
      if (t < since) continue;
      calls++; cost += Number(e.cost_cny ?? e.cost ?? 0) || 0;
    }
  } catch {}
  out.usage = calls ? `24h 内 ${calls} 次调用 · 成本 ¥${cost.toFixed(2)}` : '24h 内无调用记录';

  // 长期目标台账有没有更新（提醒别把台账放烂）
  try {
    const g = fs.statSync(path.join(ROOT, 'docs', 'goals.md'));
    const days = Math.floor((Date.now() - g.mtimeMs) / 86400000);
    out.goals = days === 0 ? '今天更新过' : `${days} 天没动`;
  } catch { out.goals = '缺 goals.md'; }

  return out;
}

function render(m) {
  const d = new Date();
  const date = `${d.getMonth() + 1}月${d.getDate()}日`;
  const bad = [];
  if (m.nova !== 'active') bad.push('内核服务 ' + m.nova);
  if (m.public !== '200') bad.push('公网 ' + m.public);
  if (/未监听/.test(m.shell)) bad.push('外壳未监听');
  const head = bad.length ? `⚠️ Nova 晨报 ${date} — ${bad.length} 项异常` : `✅ Nova 晨报 ${date}`;

  return [
    head,
    '',
    `主机 运行 ${m.uptime} · 负载 ${m.load}`,
    `内存 ${m.mem}`,
    `磁盘 ${m.disk}`,
    `服务 nova ${m.nova} · ${m.shell}`,
    `公网 nova.corepu.com ${m.public}`,
    `容器 ${m.docker}`,
    `进程 ${m.top}`,
    '',
    `代码 ${m.git}`,
    `日志 ${m.errs}`,
    `用量 ${m.usage}`,
    `台账 ${m.goals}`,
    '',
    bad.length ? `要处理的：${bad.join(' / ')}` : '没有需要你动手的。',
  ].join('\n');
}

/* ---------------- 发送 ---------------- */

async function send(text) {
  const creds = JSON.parse(fs.readFileSync(CRED, 'utf8'));
  let peer = creds.user_id;
  if (!peer) {
    try { peer = Object.keys(JSON.parse(fs.readFileSync(SESSIONS, 'utf8')))[0]; } catch {}
  }
  if (!peer) throw new Error('找不到推送目标（weixin.json 无 user_id，sessions 为空）');

  const uin = Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
  const body = JSON.stringify({
    msg: {
      from_user_id: '', to_user_id: peer,
      client_id: 'nova-mr-' + crypto.randomBytes(8).toString('hex'),
      message_type: 2, message_state: 2,
      item_list: [{ type: 1, text_item: { text: text.slice(0, 3500) } }],
    },
    base_info: BASE_INFO,
  });
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(String(creds.base_url).replace(/\/$/, '') + '/' + EP_SEND, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'X-WECHAT-UIN': uin,
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': String((2 << 16) | (2 << 8)),
        Authorization: 'Bearer ' + creds.token,
        'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      },
      body,
      signal: ctl.signal,
    });
    const txt = await r.text();
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + txt.slice(0, 160));
    return { peer, resp: txt.slice(0, 120) };
  } finally { clearTimeout(t); }
}

(async () => {
  const text = render(collect());
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  if (DRY) { console.log(`[${stamp}] (dry) 晨报内容：\n${text}`); return; }
  try {
    const r = await send(text);
    console.log(`[${stamp}] 已推送 → ${String(r.peer).slice(0, 14)} resp=${r.resp}`);
  } catch (e) {
    console.error(`[${stamp}] 推送失败：${e.message}`);
    console.log(text);
    process.exitCode = 1;
  }
})();
