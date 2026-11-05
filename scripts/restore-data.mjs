// ============================================================
// Nova — 数据恢复
//
// 从备份目录恢复 data/、models.json、sessions.db。
// 恢复前会把现有同名内容先做一次快照（防手滑），再覆盖。
//
// 用法：node scripts/restore-data.mjs [备份目录]
//   不传目录时自动取 backups/ 下最近一份。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
let src = process.argv[2] || '';
if (!src) {
  const base = path.join(ROOT, 'backups');
  const all = fs.existsSync(base) ? fs.readdirSync(base).filter(d => d.startsWith('backup-')).sort() : [];
  if (!all.length) { console.error('[restore] backups/ 下没有可用备份'); process.exit(1); }
  src = path.join(base, all[all.length - 1]);
}
if (!fs.existsSync(src)) { console.error('[restore] 备份目录不存在: ' + src); process.exit(1); }

const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const safety = path.join(ROOT, 'backups', 'pre-restore-' + ts);
fs.mkdirSync(safety, { recursive: true });

function restore(name, dstPath) {
  const from = path.join(src, name);
  if (!fs.existsSync(from)) return false;
  if (fs.existsSync(dstPath)) {
    fs.cpSync(dstPath, path.join(safety, name), { recursive: true, force: true });
    fs.rmSync(dstPath, { recursive: true, force: true });
  }
  fs.cpSync(from, dstPath, { recursive: true, force: true });
  return true;
}

const done = [];
if (restore('data', path.join(ROOT, 'data'))) done.push('data/');
if (restore('models.json', path.join(ROOT, 'apps', 'shell', 'models.json'))) done.push('models.json');
if (restore('sessions.db', path.join(os.homedir(), '.devagent', 'sessions.db'))) done.push('sessions.db');

if (!done.length) { console.error('[restore] 备份里没有可恢复的内容: ' + src); process.exit(1); }
console.log('[restore] 完成 ← ' + src);
console.log('[restore] 已恢复: ' + done.join(', '));
console.log('[restore] 恢复前旧数据快照: ' + safety);
console.log('[restore] 重启 Nova 生效：npm start');
