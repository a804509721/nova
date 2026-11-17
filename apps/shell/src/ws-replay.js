'use strict';
// ============================================================
// Nova — WS 断线重放缓冲
//
// 背景（2026-11-17 线上事故）：WebSocket 一断（刷新 / 锁屏 / 心跳超时 /
// 反代空闲超时），服务端后续所有 safeSend 都写到死 socket 上被丢弃，前端
// 重连后只拿到 running_list，断线期间的 delta / tool / done 全丢——用户只能
// 刷新页面重拉会话才看到结果。hermes 的做法（tui_gateway/event_replay.py）是
// 给每个 session 的事件盖单调 seq、存有界环形缓冲，重连带 lastSeq 补漏。
// 这里照搬这个思路，但只缓冲"发给前端的 WS 消息"，不动落盘的 events.jsonl：
//   - 每个 conv 一条有界队列（默认 512 条 / 4MB，FIFO 淘汰）
//   - record(convId, obj) 返回盖了 seq 的新对象，调用方拿它 safeSend
//   - since(convId, lastSeq) 返回 seq 更大的增量；被淘汰过就回 truncated
//   - epoch 标识本进程，前端发现变化就把水位清零（重启后 seq 从 1 重来）
//
// 纯内存、无 IO、无依赖：进程重启即清空（结果早已落库，重连走会话历史兜底）。
// ============================================================

const MAX_PER_CONV = 512;
const MAX_BYTES_PER_CONV = 4 * 1024 * 1024;
const MAX_CONVS = 64;

// epoch：进程级随机 token，重启后变化，前端据此重置 lastSeq
const EPOCH = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

// convId -> { nextSeq, items: [{seq, bytes, msg}], evictedThrough, bytes }
const buffers = new Map();

function frozenBytes(msg) {
  try { return Buffer.byteLength(JSON.stringify(msg), 'utf8'); } catch { return 0; }
}

function record(convId, obj) {
  if (!convId || !obj) return obj;
  let b = buffers.get(convId);
  if (!b) {
    b = { nextSeq: 0, items: [], evictedThrough: 0, bytes: 0 };
    buffers.set(convId, b);
    // 会话数封顶：淘汰最久没写入的那个（Map 保持插入序，最早插入的先出）
    while (buffers.size > MAX_CONVS) buffers.delete(buffers.keys().next().value);
  }
  const seq = ++b.nextSeq;
  // seq + epoch 一起盖：前端收到任意一条实时消息就能同步水位与进程代次，
  // 重连时带回来，服务端才不会把正常重连误判成「进程重启、全部重发」。
  const msg = Object.assign({}, obj, { seq, epoch: EPOCH });
  const bytes = frozenBytes(msg);
  b.items.push({ seq, bytes, msg });
  b.bytes += bytes;
  while (b.items.length > MAX_PER_CONV || b.bytes > MAX_BYTES_PER_CONV) {
    const old = b.items.shift();
    b.bytes -= old.bytes;
    b.evictedThrough = Math.max(b.evictedThrough, old.seq);
  }
  return msg;
}

// 返回 seq > lastSeq 的增量。消息已是盖过 seq 的对象副本，直接 safeSend。
function since(convId, lastSeq) {
  const b = buffers.get(convId);
  if (!b) return { items: [], truncated: false, epoch: EPOCH, latest: 0 };
  const last = Number(lastSeq) || 0;
  const items = b.items.filter(x => x.seq > last).map(x => x.msg);
  return {
    items,
    truncated: last < b.evictedThrough,
    epoch: EPOCH,
    latest: b.nextSeq,
  };
}

function forget(convId) { buffers.delete(convId); }
function reset() { buffers.clear(); }
function epoch() { return EPOCH; }

module.exports = { record, since, forget, reset, epoch, MAX_PER_CONV, MAX_BYTES_PER_CONV };
