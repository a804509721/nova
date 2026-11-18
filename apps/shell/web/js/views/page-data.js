/* 新页面的纯数据整形（无 DOM、无网络依赖，可直接单测）
 * 放在单独文件里的原因：views/*.js 会 import 带 DOM 的 utils/api，node 里跑不起来；
 * 真正值得测的是"后端返回的形状 → 页面用的形状"这一段，就把它抽出来。
 */

// 后端同一类数据有过两种返回形态（裸数组 / {executors:[…]}），统一成数组
export function normalizeList(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload[key])) return payload[key];
  if (payload && Array.isArray(payload.list)) return payload.list;
  return [];
}

// 会话列表 → 按渠道分组：某渠道有多少会话、最后一次活动时间、几个在跑
export function groupChannels(convs) {
  const groups = {};
  for (const c of Array.isArray(convs) ? convs : []) {
    const ch = (c && c.channel) || 'web';
    const g = (groups[ch] = groups[ch] || { n: 0, last: 0, running: 0 });
    g.n++;
    g.last = Math.max(g.last, Number(c.updatedAt) || 0);
    if (c.status === 'running') g.running++;
  }
  return groups;
}

// 用量汇总 → 柱状条宽度百分比（全 0 时不除零）
export function barPercents(rows, field = 'total') {
  const max = Math.max(1, ...(Array.isArray(rows) ? rows : []).map((r) => Number(r && r[field]) || 0));
  return (Array.isArray(rows) ? rows : []).map((r) => Math.max(1, Math.round(((Number(r && r[field]) || 0) / max) * 100)));
}
