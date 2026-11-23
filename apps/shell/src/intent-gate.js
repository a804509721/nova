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
/** @typedef {{intent: Intent, confidence: number, reason: string, source: 'rule'}} IntentResult */

const QUESTION_RE = new RegExp([
  '^(是吗|对吗|对吧|真的吗|能不能|可以吗|有没有|是不是|是否|为啥|为什么|怎么|如何|什么|哪个|谁|何时|难道|你觉得|你怎么看|你说说|解释|讲讲|介绍一下|讲一下|说说|区别|什么意思|想问|想了解|问一下|顺便问|感觉|我认为|我怀疑|我好奇)',
  '怎么样了?\s*[?？]?\s*$',
  '(是吧|对吧|吗|呢|么)\s*[?？]?\s*$',
  '^(你是谁|你叫什么|你的名字|你是啥)',
].join('|'), 'i');

const CHAT_RE = new RegExp(
  '^(你好|您好|hi|hello|嗨|在吗|在么|早|早上好|晚上好|谢谢|感谢|辛苦了|牛逼|厉害|不错|傻逼|垃圾|哈哈|呵呵|好的|收到|明白|了解|ok|嗯|嗯嗯|哦|噢|额|emm|啊|对|是的|不是)' +
  '[\s!！。.、~～?？,，]*$',
  'i');
const EVAL_RE = new RegExp(
  '^你(变成|变|好|真|太)[\s\S]{0,12}(傻逼|垃圾|厉害|牛逼|笨|傻)',
  'i');

// 句首祈使：动词后允许直接跟语气/宾语（弄吧、继续、画个马），不强制空格
const IMPERATIVE_RE = new RegExp([
  '^\s*(画|写|改|修|做|弄|搞|建|创建|生成|删除|删|查|搜索|搜|运行|跑|执行|继续|接着|开始|来吧|试试|整|上)(个|一下|一个|吧|出来|下)?',
  '^(帮我|请帮我|给我|替我|帮忙)',
  '\b(fix|build|create|generate|write|run|make|draw|implement|refactor|delete|add)\b',
].join('|'), 'i');

// 句中动作：动词后必须跟明确宾语/补语（防「没有改啊」被误命中）
const ACTION_RE = new RegExp([
  '(画|写|改|修|修复|做|弄|搞|建|创建|生成|删除|删|加上|加|查|搜索|搜|运行|跑|执行|试试)',
  '(一?个|一下|一下下|成|好|出来|掉|一幅|一张|一段|一份)',
].join(''), 'i');

const SHORT_PUNCT = /^[\s!！。.、~～?？,，]*$/;
const CONF_HIGH = 0.9;
const CONF_MID = 0.7;

/**
 * 三态意图分类。
 * @param {string} prompt 本轮用户输入
 * @param {string[]} [recentTurns] 预留（当前规则层未使用）
 * @returns {IntentResult}
 */
function classifyIntent(prompt, recentTurns) {
  const p = String(prompt == null ? '' : prompt).trim();
  if (!p || SHORT_PUNCT.test(p)) {
    return { intent: 'answer', confidence: CONF_HIGH, reason: '空消息/纯标点', source: 'rule' };
  }
  if (CHAT_RE.test(p) || EVAL_RE.test(p)) {
    return { intent: 'answer', confidence: CONF_HIGH, reason: '寒暄/评价短句', source: 'rule' };
  }
  if (QUESTION_RE.test(p)) {
    return { intent: 'answer', confidence: CONF_MID, reason: '确认/咨询句式', source: 'rule' };
  }
  if (IMPERATIVE_RE.test(p) || ACTION_RE.test(p)) {
    return { intent: 'execute', confidence: CONF_HIGH, reason: '明确祈使/动作动词', source: 'rule' };
  }
  return { intent: 'unclear', confidence: 0.3, reason: '规则未覆盖，置信度不足', source: 'rule' };
}

/** 意图 → 工具掩码（T 层授权：answer 态传空集） */
function toolMaskFor(intent) {
  return (intent === 'answer' || intent === 'unclear') ? [] : null;
}

/** answer 态注入的 system 约束（mask + 提示双保险） */
function systemHintFor(intent) {
  if (intent === 'answer') {
    return '【本轮模式：仅回答】用户此举是确认/咨询/寒暄，请直接给结论，禁止调用任何工具、禁止修改文件或执行命令。';
  }
  return '';
}

module.exports = { classifyIntent, toolMaskFor, systemHintFor, QUESTION_RE, CHAT_RE, EVAL_RE, ACTION_RE, IMPERATIVE_RE };
