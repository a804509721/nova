// ============================================================
// Nova — 自主规划 / 智能路由模块
// 给"Nova 中枢"加脑子：判断用户任务该派给哪个 agent，并亮出理由
// 两层：规则优先（免费快）→ 分类器兜底（调便宜模型语义判断）
// 依赖注入：factory({ models, llm }) → planner
// ============================================================
module.exports = function createPlanner({ models, llm }) {
  const findModel = models.findModel;

  // 规则优先：按任务关键词判定该派给谁；命中即返回，规则拿不准返回 null
  function routeTask(prompt) {
    const p = String(prompt || '').trim().toLowerCase();
    const has = re => re.test(p);
    // 本地/隐私 → 本地模型
    if (has(/(本地|私有|离线|不出网|隐私|ollama|局域网)/)) return { doer: 'ollama', kind: '本地/隐私任务', conf: 0.9 };
    // 编码/开发 → codex
    if (has(/(写|编写|实现|重构|开发|创建|修复|改|加|删|优化|构建|编译|部署|提交|push|commit|清理|爬虫|自动化|脚本|函数|接口|api|前端|后端|数据库|sql|项目|代码|程序|模块|组件|测试).*(代码|函数|脚本|程序|模块|项目|接口|api|前端|后端|组件|爬虫|自动化)?|(部署|搭建|上线).*(服务|系统|应用)|git|docker|npm|yarn|pip/) ) return { doer: 'codex', kind: '编码/开发任务', conf: 0.85 };
    // 命令/运维 → hermes
    if (has(/(重启|停止|启动|安装|卸载|监控|查看|检查|清理|备份|日志|进程|端口|服务器|运维|shell|命令行|执行.*命令|运行.*命令|杀.*进程|磁盘|内存|cpu)/)) return { doer: 'hermes', kind: '命令/运维任务', conf: 0.7 };
    // 对话/文字 → 便宜对话模型
    if (has(/(总结|概括|解释|翻译|讲讲|聊聊|问答|推荐|润色|改写|写.*(文章|文案|总结|报告|邮件|日报|周报|博客|方案|大纲|标题)|分析.*(文本|文章|数据|竞彩|足球|比赛)|竞彩|大乐透|彩票|预测)/)) return { doer: 'deepseek', kind: '对话/文字任务', conf: 0.8 };
    return null; // 拿不准 → 交给分类器
  }

  // 分类器：让便宜模型判断任务归属，只返回 doer + 理由
  async function classifyTask(prompt) {
    const m = (findModel('deepseek') && findModel('deepseek').canChat) ? findModel('deepseek') : findModel('minimax');
    if (!m) return { doer: 'codex', kind: '默认编码/执行', conf: 0.5 };
    const sys = '你是任务路由分类器。根据用户请求判断该交给哪个 agent，只能从这些 id 里选一个：codex(写代码/开发/部署/构建)、hermes(运维命令/执行命令/系统操作)、deepseek(对话/总结/翻译/文字/数据分析)、minimax(对话)、ollama(本地/隐私/离线)。只输出一行 JSON，不要多余文字：{"doer":"id","reason":"一句话中文理由"}。';
    let out = '';
    try {
      await llm.streamOpenAIChat(m, [{ role: 'system', content: sys }, { role: 'user', content: prompt }], d => { out += d; });
    } catch (e) { return { doer: 'codex', kind: '编码/执行（分类器不可用，默认）', conf: 0.5 }; }
    try {
      const j = JSON.parse(out.replace(/```json|```/g, '').trim());
      if (j && j.doer && findModel(j.doer)) return { doer: j.doer, kind: j.reason || '自动判断', conf: 0.6 };
    } catch {}
    return { doer: 'deepseek', kind: '对话/文字任务', conf: 0.5 };
  }

  return { routeTask, classifyTask };
};