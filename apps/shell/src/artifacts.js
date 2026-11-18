// ============================================================
// Nova — 画布产物（artifact）
//
// 一轮对话里生成的东西（一张表、一块看板、一个 HTML 小工具）不该只是聊天记录里的一段
// Markdown：把它存成产物，能反复打开、能改、能删。
//
// 存储：<dataDir>/artifacts/<convId>/<id>.json（0600）
// 结构：{ id, convId, kind:'html'|'markdown'|'board', title, body, createdAt, updatedAt }
// kind=board 时 body 是 {"columns":[{"title":"待办","cards":["..."]}]}
// ============================================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KINDS = ['html', 'markdown', 'board'];
const MAX_BODY = 512 * 1024;          // 512KB：一块画布塞不进更多有意义的东西
const MAX_TITLE = 120;

function createArtifacts({ dataDir, now = () => Date.now() }) {
  const root = path.join(dataDir, 'artifacts');

  function dirOf(convId) {
    const safe = String(convId || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!safe) throw new Error('convId 不合法');
    return path.join(root, safe);
  }

  function fileOf(convId, id) {
    const safeId = String(id || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!safeId) throw new Error('id 不合法');
    return path.join(dirOf(convId), safeId + '.json');
  }

  function write(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
  }

  function normalizeBoard(body) {
    let b = body;
    if (typeof b === 'string') {
      try { b = JSON.parse(b); } catch { throw new Error('board 的 body 必须是 JSON'); }
    }
    if (!b || !Array.isArray(b.columns)) throw new Error('board 需要 {columns:[{title,cards:[]}]}');
    return {
      columns: b.columns.slice(0, 12).map(c => ({
        title: String((c && c.title) || '未命名').slice(0, 60),
        cards: (Array.isArray(c && c.cards) ? c.cards : []).slice(0, 100).map(x => String(x).slice(0, 500)),
      })),
    };
  }

  function save({ convId, kind = 'markdown', title, body = '', id }) {
    if (!KINDS.includes(kind)) throw new Error(`kind 必须是 ${KINDS.join(' / ')}`);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    if (text.length > MAX_BODY) throw new Error(`内容超过 ${Math.round(MAX_BODY / 1024)}KB`);
    const dir = dirOf(convId);

    const obj = {
      id: String(id || crypto.randomBytes(5).toString('hex')).replace(/[^A-Za-z0-9_-]/g, ''),
      convId: String(convId),
      kind,
      title: String(title || '未命名画布').slice(0, MAX_TITLE),
      body: kind === 'board' ? normalizeBoard(text) : text,
      createdAt: now(),
      updatedAt: now(),
    };
    const file = path.join(dir, obj.id + '.json');
    if (fs.existsSync(file)) {
      try {
        const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
        obj.createdAt = prev.createdAt || obj.createdAt;
      } catch {}
    }
    write(file, obj);
    return obj;
  }

  function list(convId) {
    const dir = dirOf(convId);
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const n of names) {
      try {
        const o = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        out.push({
          id: o.id, kind: o.kind, title: o.title,
          createdAt: o.createdAt, updatedAt: o.updatedAt,
          size: typeof o.body === 'string' ? o.body.length : JSON.stringify(o.body).length,
          cards: o.kind === 'board' && o.body && o.body.columns
            ? o.body.columns.reduce((a, c) => a + c.cards.length, 0) : undefined,
        });
      } catch {}
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function get(convId, id) {
    try { return JSON.parse(fs.readFileSync(fileOf(convId, id), 'utf8')); }
    catch { return null; }
  }

  function remove(convId, id) {
    try { fs.unlinkSync(fileOf(convId, id)); return { ok: true }; }
    catch { return { ok: false, error: '画布不存在' }; }
  }

  return { save, list, get, remove, root, KINDS, MAX_BODY };
}

module.exports = { createArtifacts, KINDS, MAX_BODY };