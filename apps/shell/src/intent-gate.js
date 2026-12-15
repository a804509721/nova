'use strict';
/**
 * 意图门（Intent Gate）—— 入口分流，治「问一句答一堆」。
 * 会话 335dd54fe9a9：用户问「没有沙箱机制是吧」，Nova 甩出 294 行代码 + 一次提交。
 * 根因不是模型笨，是 harness 没有入口分流。三态（用户已拍板「严格三态」）：
 *   answer  —— 确认/寒暄/咨询，只回答，禁止调用工具
 *   execute —— 明确祈使（画/改/做/弄吧/继续），正常执行
 *   unclear —— 拿不准，先问一句，不进 run()
 * 纪律：纯函数、零 IO、零依赖；规则优先不引入模型调用；置信度不足一律 unclear。
 */

/** @typedef {'answer'|'execute'|'unclear'} Intent */
/** @typedef {{intent: Intent, confidence: number, reason: string, source: 'rule', stripTools?: boolean}} IntentResult */

const QUESTION_RE = new RegExp([
  '^(是吗|对吗|对吧|真的吗|能不能|可以吗|有没有|是不是|是否|为啥|为什么|怎么|如何|什么|哪个|谁|何时|难道|你觉得|你怎么看|你说说|解释|讲讲|介绍一下|讲一下|说说|区别|什么意思|想问|想了解|问一下|顺便问|感觉|我认为|我怀疑|我好奇)',
  '怎么样了?\\s*[?？]?\\s*$',
  '(是吧|对吧|吗|呢|么)\\s*[?？]?\\s*$',
  // 句中/句尾咨询：预览这个功能怎么做 / 应用有哪些 / 这个是什么功能
  '(怎么|如何|怎样)(做|用|弄|实现|弄成)|(有哪些|都有什么|是什么功能|什么功能|有哪些功能)\\s*[?？]?\\s*$',
  '^(你是谁|你叫什么|你的名字|你是啥)',
].join('|'), 'i');

const CHAT_RE = new RegExp(
  '^(你好|您好|hi|hello|嗨|在吗|在么|早|早上好|晚上好|谢谢|谢谢你|多谢|谢了|感谢|辛苦了|牛逼|厉害|不错|傻逼|垃圾|哈哈|呵呵|好的|收到|明白|了解|ok|嗯|嗯嗯|哦|噢|额|emm|啊|对|是的|不是)' +
  '[\\s!！。.、~～?？,，]*$',
  'i');
const EVAL_RE = new RegExp(
  '^你(变成|变|好|真|太)[\\s\\S]{0,12}(傻逼|垃圾|厉害|牛逼|笨|傻)',
  'i');

// 句首祈使：动词后允许直接跟语气/宾语（弄吧、继续、画个马），不强制空格
const IMPERATIVE_RE = new RegExp([
  '^\\s*(画|写|改|修|做|弄|搞|建|创建|生成|删除|删|查|搜索|搜|运行|跑|执行|继续|接着|开始|来吧|试试|整|上|打开|访问|部署|发布|上线|下载|上传|导出|导入|重启|启动|挂着|挂上|打开|修一下)(个|一下|一个|吧|出来|下)?',
  '^(帮我|请帮我|给我|替我|帮忙)',
  // 「让我…」「我想…」后面跟动作：让我公网可以访问吧 / 我想看那个页面
  '^(让|给|帮|替|叫)我[\\s\\S]{0,8}(看|做|改|跑|用|试|开|挂|部|发|连|查|拿|要|访问|部署|发布|上线)',
  '^(我|咱|咱们)(想|要|打算|准备)[\\s\\S]{0,8}(看|做|改|跑|用|试|开|挂|部|发|连|查|访问|部署|发布|上线)',
  '\\b(fix|build|create|generate|write|run|make|draw|implement|refactor|delete|add)\b',
].join('|'), 'i');

// 句中动作：动词后必须跟明确宾语/补语（防「没有改啊」被误命中）
const ACTION_RE = new RegExp([
  '(画|写|改|修|修复|做|弄|搞|建|创建|生成|删除|删|加上|加|查|搜索|搜|运行|跑|执行|试试)',
  '(一?个|一下|一下下|成|好|出来|掉|一幅|一张|一段|一份)',
].join(''), 'i');

// 明确产物请求：做一个 HTML / 写个网页 / 生成动画 / 整个可视化小工具。
// 线上事故（会话 6a42032412cb）：「请制作一个单文件 HTML…」——「制作」不在动词表、
// 「请」也不在「请帮我」里，规则没命中 → unclear；用户催一句「？」→ answer 摘空工具，
// 模型只能把源码当文本吐出来，用户还得再说「我要直接能预览的啊」。这类请求必须判执行。
// 必须"产物动词 + 产物名词"同时出现才算，且排除疑问句（怎么/如何…做 是咨询不是下单）。
// 用 lookahead 而非裸 |，避免「应用」「面板」这类常见词单独命中把咨询句误判成执行。
const ARTIFACT_VERB = '(做|制作|写|生成|搞|整|搭|建|开发|画)';
const ARTIFACT_NOUN = '(html|网页|页面|网站|动画|可视化|小工具|看板|面板|demo|演示|svg|canvas)';
const ARTIFACT_RE = new RegExp(
  '^(?=[\\s\\S]{0,40}' + ARTIFACT_NOUN + ')'
  + '(?![\\s\\S]{0,12}(怎么|如何|啥|什么叫))'
  + '[\\s\\S]{0,20}' + ARTIFACT_VERB,
  'i');

// 承接产物类短追问：「？」「直接能预览」「生成啊」「源码呢」——这些话本身没有动词，
// 但它们是催促上一轮没做完的产物。上一轮是执行态就继承执行，别摘工具。
const NUDGE_RE = new RegExp(
  '^(？+|\\?+|嗯\\?+|(我(要|想)|给我|直接|怎么|为啥|为什么)?\\s*'
  + '(直接)?(能|可以)?\\s*(直接)?预览|'
  + '(生成|源码|结果|预览|页面|html)\\s*(啊呢吗嘛|呢|啊|出来没|好了没|弄好没|做完了吗)|'
  + '出来没|好了没|弄好没|做完了吗|继续|then|go on)',
  'i');

const SHORT_PUNCT = /^[\s!！。.、~～?？,，]*$/;
const CONF_HIGH = 0.9;
const CONF_MID = 0.7;

/**
 * 三态意图分类。
 * @param {string} prompt 本轮用户输入
 * @param {{lastAssistantAsked?: boolean, lastIntent?: string, lastAssistantWorked?: boolean}} [ctx]
 *        上一轮助手是否在提问澄清 / 上一轮意图 / 上一轮是否在执行产出（用于承接催促）
 * @returns {IntentResult}
 */
function classifyIntent(prompt, ctx) {
  const p = String(prompt == null ? '' : prompt).trim();
  if (!p || SHORT_PUNCT.test(p)) {
    // 纯标点（多为「？」催促）：上一轮在执行产出就继承执行，别把工具摘空。
    if (ctx && ctx.lastAssistantWorked) {
      return { intent: 'execute', confidence: CONF_MID, reason: '催促上一轮执行产出的纯标点', source: 'rule' };
    }
    return { intent: 'answer', confidence: CONF_HIGH, reason: '空消息/纯标点', source: 'rule', stripTools: true };
  }
  if ((ctx && ctx.lastAssistantWorked) && NUDGE_RE.test(p)) {
    return { intent: 'execute', confidence: CONF_MID, reason: '承接上一轮产物的短催促', source: 'rule' };
  }
  if (ARTIFACT_RE.test(p)) {
    return { intent: 'execute', confidence: CONF_HIGH, reason: '明确产物请求（HTML/网页/可视化）', source: 'rule' };
  }
  if (CHAT_RE.test(p) || EVAL_RE.test(p)) {
    return { intent: 'answer', confidence: CONF_HIGH, reason: '寒暄/评价短句', source: 'rule', stripTools: true };
  }
  if (QUESTION_RE.test(p)) {
    // 咨询句里混着大量「能归档一些吗」「能弄成gif吗」「你能帮我找到免费的模型吗」——
    // 这些是请求/求助，不是纯纯问答。线上 451 条真实样本里，answer 90 条中至少 20 条
    // 属于这类误伤，被摘空工具后模型只能嘴上回答、干不了活。
    // 判 answer 保留（语气是咨询），但 stripTools=false 放行工具，让模型自己判断要不要动手。
    return { intent: 'answer', confidence: CONF_MID, reason: '确认/咨询句式', source: 'rule', stripTools: false };
  }
  if (IMPERATIVE_RE.test(p) || ACTION_RE.test(p)) {
    return { intent: 'execute', confidence: CONF_HIGH, reason: '明确祈使/动作动词', source: 'rule' };
  }
  // 承接：上一轮助手正在提问澄清，用户这句是短回答 → 继承「执行」。
  // 线上事故（会话 1ed0b46d2f2f）：助手问「临时链接还是长期部署」，用户答
  // 「临时的 我想看」，规则判 unclear → 工具被摘空 → 模型改用文本协议喊工具，
  // 吐出 <｜｜DSML｜｜> 乱码，连着三轮全废。短回答本身不含动词，规则永远判不出来。
  if (ctx && ctx.lastAssistantAsked && p.length <= 30 && !/[?？]/.test(p)) {
    return { intent: 'execute', confidence: CONF_MID, reason: '承接上一轮澄清提问的短回答', source: 'rule' };
  }
  return { intent: 'unclear', confidence: 0.3, reason: '规则未覆盖，置信度不足', source: 'rule' };
}

/**
 * 意图 → 工具掩码（T 层授权）。
 * 传字符串（兼容旧调用）：'answer' → []，其余 → null。
 * 传分类结果对象：只有 stripTools!==false 的 answer 才摘工具。
 *   —— 咨询句（QUESTION_RE）虽判 answer，但里面混着「能归档吗」「能弄成gif吗」这类
 *   求助，摘空后模型干不了活。放行工具由模型自己判断要不要动手。
 * unclear/execute 一律保留全工具：摘空后模型想动手会退回文本协议（DSML）手写调用，
 * 外壳只认结构化 tool_calls → 那坨标记当正文显示，比给工具危险得多。
 */
function toolMaskFor(result) {
  const intent = (result && typeof result === 'object') ? result.intent : result;
  if (intent !== 'answer') return null;
  if (result && typeof result === 'object' && result.stripTools === false) return null;
  return [];
}

/** answer 态注入的 system 约束（mask + 提示双保险）；咨询类放行工具时不注入禁令 */
function systemHintFor(result) {
  const intent = (result && typeof result === 'object') ? result.intent : result;
  const strip = !(result && typeof result === 'object' && result.stripTools === false);
  if (intent === 'answer' && strip) {
    return '【本轮模式：仅回答】用户此举是确认/寒暄，请直接给结论，禁止调用任何工具、禁止修改文件或执行命令。'
      // 工具表被摘空这件事本身不许说出来。线上原话：「陛下好。这轮没给我工具，就纯聊」
      // —— 用户只是打个招呼，却在听机器汇报自己的运行状态。
      + '不要提及工具是否可用、不要说明自己在什么模式，按平常说话即可。';
  }
  return '';
}

module.exports = { classifyIntent, toolMaskFor, systemHintFor, QUESTION_RE, CHAT_RE, EVAL_RE, ACTION_RE, IMPERATIVE_RE, ARTIFACT_RE, NUDGE_RE };
