/* ===== 会话归属判定（纯函数，无 DOM 依赖，可单测） =====
 *
 * 背景（真实故障）：微信通道发起的 run 走 safeSend → broadcast，事件带自己的 convId，
 * 前端 ws.js 在 `start` 里无条件 `state.currentConv = m.convId`。
 * 于是你在网页里正看着 A 会话，微信里发一句，A 的输入区被切到「微信 · xxx」，
 * 微信那条回复直接流进你眼前的对话 —— 用户原话：「微信的回复为什么会在当前对话出现」。
 *
 * 判据不是"谁最后收到消息"，而是"这条事件属不属于我眼前这段对话"：
 *   - 渠道会话（channel 非 web）：只有当前正好在看这个会话，才算自己的；
 *   - 网页会话：convId 与当前会话不一致就是别的标签/别的会话在跑。
 */

export function isForeignRun(ev, currentConv) {
  if (!ev || !ev.convId) return false;
  const cid = String(ev.convId);
  const cur = currentConv == null ? '' : String(currentConv);
  if (ev.channel && ev.channel !== 'web') return cid !== cur;
  if (!cur) return false;                 // 还没有打开的会话：这是首轮，认领即可
  return cid !== cur;
}

/* 首屏打开哪个会话。
 * 不能直接取 list[0]：列表按 updatedAt 倒序，而微信会话只要有来消息就跳到第一位，
 * 一刷新页面就被扔进「微信 · xxx」。优先续上次打开的那个，其次最近一个网页会话。 */
export function pickInitialConv(list, savedId) {
  if (!Array.isArray(list) || !list.length) return null;
  const saved = savedId == null ? '' : String(savedId);
  // 记忆里的会话如果是「渠道会话」（微信等），不自动恢复：渠道对话有自己的入口，
  // 自动打开一次旧副本就再也找不回现场了（2026-11-18 实况：刷新后停在 141 条的旧微信会话，
  // 计划卡片当然是 0/0，看起来像"计划不动了"）。
  const savedConv = saved ? list.find((c) => c && c.id === saved) : null;
  if (savedConv && !savedConv.channel) return saved;
  const own = list.find((c) => c && !c.channel);
  return (own || list[0]).id;
}
