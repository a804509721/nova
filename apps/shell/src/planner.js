// ============================================================
// Nova — 自主规划 / 智能路由模块
// 给"Nova 中枢"加脑子：判断用户任务该派给哪个 agent，并亮出理由
// 两层：规则优先（免费快）→ 分类器兜底（调便宜模型语义判断）
// 依赖注入：factory({ models, llm, isAgentAvailable }) → planner
//
// 可用性约束：路由前先确认目标执行器真的能跑（见 agent-availability.js）。
// 否则会出现「把任务派给没装的 hermes → 用户只看到一行 spawn ENOENT」的死路。
// ============================================================
module.exports = function createPlanner({ models, llm, isAgentAvailable }) {
  const findModel = models.findModel;
  // 没注入探测函数时一律视为可用（保持向后兼容，单测里不必造 mock）
  const avail = typeof isAgentAvailable === 'function' ? isAgentAvailable : () => true;
  // 纯对话模型不是"执行器"，不参与可用性判断
  const CHAT_ONLY = new Set(['deepseek', 'minimax', 'ollama', 'qwen38max', 'huoshan']);

  // 选中 doer；执行器不可用则降级到内核（仓库自带，唯一保证能跑的执行器）
  function pick(doer, kind, conf) {
    if (CHAT_ONLY.has(doer) || doer === 'nova-kernel') return { doer, kind, conf };
    if (avail(doer)) return { doer, kind, conf };
    return { doer: 'nova-kernel', kind: `${kind}（${doer} 未安装，改用内核）`, conf: Math.min(conf, 0.6) };
  }

  // 规则优先：按任务关键词判定该派给谁；命中即返回，规则拿不准返回 null
  function routeTask(prompt) {
    const p = String(prompt || '').trim().toLowerCase();
    const has = re => re.test(p);

    // 文件 / 目录浏览 → 内核（自带 fs / shell 工具，不需要外部 agent）
    // 必须排在"运维命令"规则之前：以前「看桌面有哪些文件」会被下面的"查看"命中
    // 派给 hermes，而这台机器上 hermes 根本不存在。
    if (has(/(桌面|文件夹|目录|文件列表|有哪些文件|有什么文件|看下.{0,6}文件|看看.{0,6}文件|列出.{0,6}文件|列一下.{0,6}文件|打开.{0,4}(目录|文件夹)|文件在哪|最近.{0,4}文件)/)) {
      return pick('nova-kernel', '文件/目录查看', 0.9);
    }
    // 本机信息 / 系统状态 → 必须给 Agent（要真跑命令才拿得到）
    // 事故：问「帮我看下当前电脑的配置」被分类成"对话"，派给没有工具的对话模型，
    // 模型于是把工具调用当正文吐了出来（用户看到一串特殊 token）。
    // 放在最前面，优先于下面的运维/编码规则。
    if (has(/(电脑|本机|这台机器|机器|硬件|系统|操作系统|配置|规格|型号|显卡|gpu|内存条|硬盘|磁盘空间|显示器|分辨率|cpu|处理器).{0,12}(配置|信息|参数|规格|怎么样|如何|多少|多大|是什么|查|看|列)|(查|看|列|显示|说说).{0,8}(电脑|本机|机器|硬件|系统|配置|内存|cpu|显卡|磁盘|硬盘)/)) {
      return pick('nova-kernel', '本机信息/系统任务', 0.9);
    }
    // 本地/隐私 → 本地模型
    if (has(/(本地|私有|离线|不出网|隐私|ollama|局域网)/)) return pick('ollama', '本地/隐私任务', 0.9);
    // 编码/开发 → codex
    if (has(/(写|编写|实现|重构|开发|创建|修复|改|加|删|优化|构建|编译|部署|提交|push|commit|清理|爬虫|自动化|脚本|函数|接口|api|前端|后端|数据库|sql|项目|代码|程序|模块|组件|测试).*(代码|函数|脚本|程序|模块|项目|接口|api|前端|后端|组件|爬虫|自动化)?|(部署|搭建|上线).*(服务|系统|应用)|git|docker|npm|yarn|pip/) ) return pick('codex', '编码/开发任务', 0.85);
    // 命令/运维 → hermes
    // 只匹配明确的运维动作；"查看/检查/磁盘/内存"这类泛词已上移给内核，
    // 否则一句"看下磁盘空间"就会绕到未安装的外部 agent 上。
    if (has(/(重启|停止服务|启动服务|安装|卸载|监控|备份|日志|进程|端口|服务器|运维|shell|命令行|执行.{0,6}命令|运行.{0,6}命令|杀.{0,4}进程|定时任务|计划任务)/)) {
      return pick('hermes', '命令/运维任务', 0.7);
    }
    // 对话/文字 → 便宜对话模型
    if (has(/(总结|概括|解释|翻译|讲讲|聊聊|问答|推荐|润色|改写|写.*(文章|文案|总结|报告|邮件|日报|周报|博客|方案|大纲|标题)|分析.*(文本|文章|数据|竞彩|足球|比赛)|竞彩|大乐透|彩票|预测)/)) return pick('deepseek', '对话/文字任务', 0.8);
    return null; // 拿不准 → 交给分类器
  }

  // 分类器：让便宜模型判断任务归属，只返回 doer + 理由
  async function classifyTask(prompt) {
    const m = (findModel('deepseek') && findModel('deepseek').canChat) ? findModel('deepseek') : findModel('minimax');
    if (!m) return pick('codex', '默认编码/执行', 0.5);
    // 只把当前真实可用的执行器列给分类器，避免它选一个装都没装的 id
    const catalog = [
      ['codex', '写代码/开发/部署/构建'],
      ['hermes', '运维命令/执行命令/系统操作'],
      ['nova-kernel', '本机信息/文件查看/通用执行'],
      ['deepseek', '对话/总结/翻译/文字/数据分析'],
      ['minimax', '对话'],
      ['ollama', '本地/隐私/离线'],
    ].filter(([id]) => CHAT_ONLY.has(id) || avail(id));
    const sys = '你是任务路由分类器。根据用户请求判断该交给哪个 agent，只能从这些 id 里选一个：'
      + catalog.map(([id, d]) => `${id}(${d})`).join('、')
      + '。只输出一行 JSON，不要多余文字：{"doer":"id","reason":"一句话中文理由"}。';
    let out = '';
    try {
      await llm.streamOpenAIChat(m, [{ role: 'system', content: sys }, { role: 'user', content: prompt }], d => { out += d; });
    } catch (e) { return pick('codex', '编码/执行（分类器不可用，默认）', 0.5); }
    try {
      const j = JSON.parse(out.replace(/```json|```/g, '').trim());
      if (j && j.doer && findModel(j.doer)) return pick(j.doer, j.reason || '自动判断', 0.6);
    } catch {}
    return pick('deepseek', '对话/文字任务', 0.5);
  }

  return { routeTask, classifyTask };
};
