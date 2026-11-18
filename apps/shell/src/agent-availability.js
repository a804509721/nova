// ============================================================
// Nova — 执行器可用性探测
// 解决的问题：路由只按关键词判断"该谁干"，从不看那条路到底通不通。
// 用户看到的只是一行 `spawn ENOENT`，任务直接死掉，也没有降级。
//
// 现在只剩两条路要探：nova-kernel（本地内核）与 node（远程节点）。
// codex / hermes / dsh 的探测分支已随执行器一起删除——探测一个不存在的
// 执行器，只会让它永远"不可用"，从而把路由逼到别的分支上。
//
// 做法：带缓存的轻量握手（--version），路由前把不可用的执行器过滤掉。
// 缓存 60s，避免每条消息都起子进程；进程退出码/输出只作"存在性"判断。
// ============================================================
const fs = require('fs');

module.exports = function createAgentAvailability({ config, nodeService }) {
  const TTL = Number(process.env.NOVA_AGENT_PROBE_TTL_MS) || 60 * 1000;
  const cache = new Map(); // id -> { ok, version, reason, at }
  const inflight = new Map();

  function kernelReady() {
    const bin = config.novaKernelBin;
    if (!bin) return { ok: false, reason: '内核未构建（缺 kernel/.venv）' };
    try { return fs.statSync(bin).isFile() ? { ok: true, version: bin } : { ok: false, reason: '内核可执行文件不存在' }; }
    catch { return { ok: false, reason: '内核可执行文件不存在' }; }
  }

  function remoteNodeReady() {
    try {
      // node-service 导出的是 listNodes()，不是 list()——之前写错导致节点探测永远报离线。
      const list = nodeService && nodeService.listNodes ? nodeService.listNodes() : [];
      const online = (list || []).filter(n => n && (n.online || n.connected));
      return online.length
        ? { ok: true, version: `${online.length} 个节点在线` }
        : { ok: false, reason: '没有在线节点' };
    } catch { return { ok: false, reason: '节点服务不可用' }; }
  }

  // 返回 { ok, version, reason, at }
  async function probe(id) {
    const now = Date.now();
    const hit = cache.get(id);
    if (hit && now - hit.at < TTL) return hit;

    if (inflight.has(id)) return inflight.get(id);

    const task = (async () => {
      let res;
      if (id === 'nova-kernel') res = kernelReady();
      else if (id === 'node') res = remoteNodeReady();
      else res = { ok: false, reason: '未知执行器（本机只有 nova-kernel 与 node 两条路）' };
      const out = { ...res, at: Date.now() };
      cache.set(id, out);
      inflight.delete(id);
      return out;
    })();

    inflight.set(id, task);
    return task;
  }

  function cached(id) { return cache.get(id) || null; }

  // 同步判断：还没探测过的一律先当可用，避免首屏阻塞；warm() 会预热
  function isAvailable(id) {
    const c = cache.get(id);
    if (!c) return true;
    return !!c.ok;
  }

  // 预热所有已知执行器（启动时调用，不阻塞主流程）
  // 并行探测：串行的话每条路各有 8s 超时，最坏会拖很久才建好缓存
  async function warm(ids = ['nova-kernel', 'node']) {
    const results = await Promise.all(ids.map(async id => {
      try { return [id, await probe(id)]; }
      catch (e) { return [id, { ok: false, reason: e.message, at: Date.now() }]; }
    }));
    return Object.fromEntries(results);
  }

  function snapshot() {
    const out = {};
    for (const [k, v] of cache) out[k] = { ok: v.ok, version: v.version || '', reason: v.reason || '' };
    return out;
  }

  return { probe, warm, isAvailable, cached, snapshot };
};
