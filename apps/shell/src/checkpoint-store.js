'use strict';
/**
 * 快照的读取与还原（外壳侧）。
 *
 * 磁盘格式由内核定义，见 `kernel/nova_kernel/core/checkpoint.py`：
 *
 *   <workspace>/.nova/checkpoints/
 *     <id>/manifest.json          {id, created, label, root, files, bytes, entries:[{path,sha1,size,stored}]}
 *     blobs/<sha1>                文件内容（按 sha1 去重）
 *
 * 为什么这里要再实现一遍：内核是 Python、外壳是 Node，设置页要同步返回列表与
 * 预览，走 ACP 太重。所以只重写**读写格式**这几行，不重写"什么时候打快照"。
 * 格式契约由 `tests/checkpoint-store.test.js` 用手写 manifest 钉住——内核那边
 * 改字段名，这个测试会先红。
 *
 * 安全默认：预览不写盘；还原必须显式调用；不删"快照之后新建的文件"除非显式要求。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEEP_LIMIT = 20;

function storeDir(workspace) {
  return path.join(workspace || process.cwd(), '.nova', 'checkpoints');
}

function sha1File(file) {
  const h = crypto.createHash('sha1');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

/**
 * 列出快照，最新在前。
 *
 * 排序键与内核保持一致：优先 created_ns（纳秒），老 manifest 没有就按 created 毫秒折算。
 * 只用毫秒会在"同一毫秒连做两份"时撞车，顺序退化成 readdir 顺序 ——
 * 界面上的"最近一份"就成了随机的（内核侧同一个坑，测试 6 跑 1 挂）。
 */
function list(workspace, limit = KEEP_LIMIT) {
  const dir = storeDir(workspace);
  let ids;
  try {
    ids = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  } catch {
    return [];
  }
  const order = meta => Number(meta.created_ns) > 0
    ? Number(meta.created_ns)
    : (Number(meta.created) || 0) * 1e6;
  const items = [];
  for (const id of ids) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, id, 'manifest.json'), 'utf8'));
      items.push({
        id: meta.id || id,
        created: Number(meta.created) || 0,
        createdNs: order(meta),
        label: meta.label || '',
        files: Number(meta.files) || 0,
        bytes: Number(meta.bytes) || 0,
        truncated: !!meta.truncated,
      });
    } catch {
      // 半成品目录（写到一半崩了）直接跳过，不因为一个坏快照让整页报错
    }
  }
  items.sort((a, b) => (b.createdNs - a.createdNs) || String(a.id).localeCompare(String(b.id)));
  return items.slice(0, limit);
}

function loadManifest(workspace, id) {
  const dir = storeDir(workspace);
  const wanted = (!id || id === 'latest')
    ? (list(workspace, 1)[0] || {}).id
    : id;
  if (!wanted) {
    const err = new Error('这个工作区还没有任何快照');
    err.code = 'NO_SNAPSHOT';
    throw err;
  }
  const file = path.join(dir, wanted, 'manifest.json');
  if (!fs.existsSync(file)) {
    const err = new Error(`找不到快照 ${wanted}`);
    err.code = 'NOT_FOUND';
    throw err;
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function safeJoin(root, rel) {
  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

/** 预览：只计算要改什么，不写盘。 */
function preview(workspace, id, opts = {}) {
  const meta = loadManifest(workspace, id);
  const root = workspace || process.cwd();
  const blobs = path.join(storeDir(root), 'blobs');
  const toRestore = [];
  const missingBlob = [];
  let unchanged = 0;

  for (const e of meta.entries || []) {
    if (!e || !e.stored || !e.sha1) continue;
    const abs = safeJoin(root, e.path);
    if (!abs) continue;
    if (!fs.existsSync(path.join(blobs, e.sha1))) { missingBlob.push(e.path); continue; }
    try {
      if (fs.existsSync(abs) && sha1File(abs) === e.sha1) { unchanged += 1; continue; }
    } catch { /* 读不了就当需要还原 */ }
    toRestore.push(e.path);
  }

  const toDelete = opts.removeCreated ? findCreated(root, meta) : [];
  return {
    checkpoint: meta.id,
    label: meta.label || '',
    created: Number(meta.created) || 0,
    toRestore,
    toDelete,
    unchanged,
    missingBlob,
    truncated: !!meta.truncated,
  };
}

/** 快照之后新建、且不在快照清单里的文件（用于 removeCreated）。 */
function findCreated(root, meta) {
  const known = new Set((meta.entries || []).map(e => e.path));
  const cutoff = (Number(meta.created) || 0) / 1000;
  const skip = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.nova',
    'dist', 'build', '.cache', 'target']);
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (known.has(rel)) continue;
      try {
        if (fs.statSync(full).mtimeMs / 1000 > cutoff) out.push(rel);
      } catch { /* 忽略 */ }
    }
  };
  walk(root);
  return out;
}

/** 真正还原。破坏性操作，调用方必须先给用户看 preview。 */
function restore(workspace, id, opts = {}) {
  const plan = preview(workspace, id, opts);
  const root = workspace || process.cwd();
  const blobs = path.join(storeDir(root), 'blobs');
  const meta = loadManifest(workspace, id);
  const errors = [];
  let restored = 0;
  let deleted = 0;

  for (const rel of plan.toRestore) {
    const entry = (meta.entries || []).find(e => e.path === rel);
    const abs = safeJoin(root, rel);
    if (!entry || !abs) continue;
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = abs + '.nova-restore-tmp';
      fs.copyFileSync(path.join(blobs, entry.sha1), tmp);
      fs.renameSync(tmp, abs);
      restored += 1;
    } catch (e) {
      errors.push(`${rel}: ${e.message}`);
    }
  }
  for (const rel of plan.toDelete) {
    const abs = safeJoin(root, rel);
    if (!abs) continue;
    try { fs.unlinkSync(abs); deleted += 1; }
    catch (e) { errors.push(`${rel}: ${e.message}`); }
  }
  return { ok: errors.length === 0, checkpoint: plan.checkpoint, restored, deleted, errors };
}

module.exports = { storeDir, list, preview, restore, loadManifest };
