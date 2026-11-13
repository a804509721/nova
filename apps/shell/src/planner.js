// ============================================================
// Nova — 任务路由模块
//
// 单执行器阶段：所有输入只交给 Nova 内核。
//
// 之前这里是「关键词规则 + LLM 分类器」在 codex / hermes / 内核之间挑人，
// 实测副作用：一句「哇你还会自我修复和进化了吗」因为含「修复」被判成编码
// 任务派给 codex，而 codex 上游 502，闲聊也跟着失败；分类器本身每轮还要
// 多花一次 LLM 调用。现在用户要集中打磨内核能力，路由层直接收口。
//
// 规则 / 分类器的历史实现留在 git 历史里，恢复多执行器时取回即可，
// 同时把 models-service.js 的 ONLY_NOVA 改回 false。
// ============================================================
const ACTIVE_EXECUTOR = 'nova-kernel';

module.exports = function createPlanner(_deps) {
  // 每次返回新对象，避免调用方改写共享常量
  const only = () => ({ doer: ACTIVE_EXECUTOR, kind: 'Nova 内核执行', conf: 1 });
  function routeTask() { return only(); }
  async function classifyTask() { return only(); }
  return { routeTask, classifyTask };
};
