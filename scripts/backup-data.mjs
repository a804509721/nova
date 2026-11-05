// ============================================================
// Nova — 数据备份
//
// 备份内容（运行时数据 + 密钥 + 内核会话库）：
//   data/                      会话/事件流/用量/审批/任务等项目运行数据
//   apps/shell/models.json     模型与 API 密钥（仅本机，不进 Git）
//   ~/.devagent/sessions.db    内核会话（含断点续跑检查点）
//
// 用法：node scripts/backup-data.mjs [备份目录] [--keep N]
//   默认备份到 backups/，保留最近 10 份，超出自动清理。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const argv = process.argv.slice(2);
const keepIdx = argv.indexOf('--keep');
const KEEP = keepIdx >= 0 ? Math.max(1, Number(argv[keepIdx + 1]) || 10) : 10;
const outBase = (keepIdx >= 0 ? argv.slice(0, keepIdx).join(' ') : argv.join(' ')).trim()
  || path.join(ROOT, 'backups');

const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dest = path.join(outBase, 'backup-' + ts);

function copyIfExists(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.cpSync(src, dst, { recursive: true, force: true });
  return true;
}

fs.mkdirSync(dest, { recursive: true });
const items = [
  ['data', 'data'],
  [path.join(ROOT, 'apps', 'shell', 'models.json'), 'models.json'],
  [path.join(os.homedir(), '.devagent', 'sessions.db'), 'sessions.db'],
];
const done = [];
for (const [src, name] of items) {
  if (copyIfExists(src, path.join(dest, name))) done.push(name);
}

// 清理旧备份，只保留最近 KEEP 份
let removed = 0;
if (fs.existsSync(outBase)) {
  const all = fs.readdirSync(outBase).filter(d => d.startsWith('backup-')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) {
    fs.rmSync(path.join(outBase, old), { recursive: true, force: true });
    removed++;
  }
}

console.log('[backup] 完成 → ' + dest);
console.log('[backup] 已备份: ' + done.join(', '));
if (removed) console.log('[backup] 清理旧备份 ' + removed + ' 份（保留最近 ' + KEEP + ' 份）');
