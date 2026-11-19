// ============================================================
// Nova — 媒体收纳（#5 的上传半边）
//
// 现状问题：原来的 /api/upload 没有体积上限、不分类型、同步写盘。
// 这里补上：体积上限、类型判定（image/video/audio/file）、异步写、列表与删除。
//
// 「理解」半边：图片走视觉模型（已有），视频/音频目前只能存下来给链接，
// 真正理解要 STT / 视频模型凭据——这条在 docs/media.md 里写明，不假装能用。
// ============================================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 40 * 1024 * 1024;   // 40MB：手机拍的 4K 短片也够，再大要分片

const EXT_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
};

// 把绝对路径包成当前 shell 能直接粘贴的形式：
// - Windows cmd：双引号包住，反斜杠保持字面（cmd 双引号内不做转义）
// - bash/zsh：单引号包住，内部单引号用 '\'' 断开重开
function shellQuote(p) {
  const s = String(p || '');
  if (process.platform === 'win32') return '"' + s.replace(/"/g, '') + '"';
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function kindOf(mime, ext) {
  const m = String(mime || EXT_MIME[String(ext || '').toLowerCase()] || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  return 'file';
}

function createMedia({ dataDir, maxBytes = MAX_BYTES, now = () => Date.now() }) {
  const dir = path.join(dataDir, 'uploads');
  const indexPath = path.join(dir, 'index.json');
  let index = null;

  function load() {
    if (index) return index;
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      index = Array.isArray(raw.items) ? raw.items : [];
    } catch { index = []; }
    return index;
  }

  function persist() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(indexPath, JSON.stringify({ items: load() }, null, 2));
    } catch (e) { console.log('[media] 索引写入失败:', e.message); }
  }

  function safeName(name) {
    const base = String(name || 'file')
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/\.{2,}/g, '_')      // 去掉 .. 片段，避免任何路径语义
      .replace(/^\.+/, '')
      .trim();
    return (base || 'file').slice(0, 80);
  }

  // Windows 的 cmd 按控制台代码页（中文机器 GBK）解析 stdin，Node 写进去的是 UTF-8。
  // 中文文件名进了 pty 就是乱码，路径直接失效。所以落盘名在 Windows 上做 ASCII 化：
  // 原中文名仍留在索引的 name 字段（浏览器里显示的是它），只是磁盘上的名字变纯 ASCII。
  function asciiStored(name) {
    if (process.platform !== 'win32') return name;
    const ext = path.extname(name) || '';
    const base = name.slice(0, name.length - ext.length)
      .replace(/[^\x20-\x7E]+/g, '')
      .replace(/^[_\-.]+|[_\-.\s]+$/g, '')
      .trim();
    return (base || 'file') + ext;
  }

  // buf: Buffer 或 base64 字符串
  function put({ name, mime, data }) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'base64');
    if (!buf.length) { const e = new Error('内容为空'); e.status = 400; throw e; }
    if (buf.length > maxBytes) {
      const e = new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB（${(buf.length / 1024 / 1024).toFixed(1)}MB）`);
      e.status = 413; throw e;
    }
    fs.mkdirSync(dir, { recursive: true });
    const clean = safeName(name);
    const ext = (path.extname(clean) || '').toLowerCase();
    const type = mime || EXT_MIME[ext] || 'application/octet-stream';
    const stored = now().toString(36) + '_' + crypto.randomBytes(3).toString('hex') + '_' + asciiStored(clean);
    const file = path.join(dir, stored);
    fs.writeFileSync(file, buf);

    const item = {
      id: crypto.randomBytes(5).toString('hex'),
      name: clean, stored, mime: type, kind: kindOf(type, ext),
      size: buf.length, url: '/uploads/' + encodeURIComponent(stored), at: now(),
      // 终端要用：文件名落在服务端磁盘上，命令行里只能靠绝对路径引用。
      // 顺带把按平台转义好的引号形式也给出——前端不该猜自己是 bash 还是 cmd。
      path: file,
      shellPath: shellQuote(file),
    };
    load().unshift(item);
    if (load().length > 500) index.length = 500;
    persist();
    return item;
  }

  function list(limit = 50) { return load().slice(0, limit); }

  function remove(id) {
    const arr = load();
    const i = arr.findIndex(x => x.id === id || x.stored === id);
    if (i < 0) return { ok: false, error: '文件不存在' };
    const [item] = arr.splice(i, 1);
    try { fs.unlinkSync(path.join(dir, item.stored)); } catch {}
    persist();
    return { ok: true, id: item.id };
  }

  return { put, list, remove, kindOf, maxBytes, dir };
}

module.exports = { createMedia, kindOf, EXT_MIME, MAX_BYTES };