'use strict';
// ============================================================
// 过滤模型吐出的"原始工具调用标记"
//
// 真实事故（用户截图）：纯对话模式下问「帮我看下当前电脑的配置」，
// 模型把工具调用当正文吐了出来：
//     <｜tool▁calls｜>
//     <｜tool▁invoke name="Bash"｜>{"command":"uname -a"}<｜/tool▁invoke｜>
//     <｜/tool▁calls｜>
// 前端只能原样当文字渲染 —— 用户看到的就是"一串乱码 + 完成(0s)"。
//
// 为什么会这样：这些是模型厂商的**特殊 token**（不是正文），
// 只有在请求里带了 tools 且按协议解析时才有意义。纯对话路径没给 tools，
// 模型却仍然按 agent 习惯输出，服务端又没解析，于是变成裸文本。
//
// 三层防护（本文件是第一层）：
//   1. 流式过滤：碰到工具块就整段吞掉，绝不让它进正文；
//   2. 收尾兜底：结束时若还停在工具块里，直接丢弃（不留半截标记）；
//   3. 若过滤后啥都不剩，调用方给出"这条需要 Agent 能力"的明确提示。
//
// 标记有两种竖线：全角 `｜`(U+FF5C) 与半角 `|`，名字里的空格可能是
// 普通下划线或 `▁`(U+2581)，所以一律按"<[｜|]tool ... >"匹配，不做精确字符串比较。
// ============================================================

// 只认"工具块"这一层：open 必须带 calls，close 必须是 /tool…calls。
// 不能写成宽松的 `</tool[^>]*>`：块内还有 <｜/tool▁invoke｜> 这种**内层**结束标记，
// 宽松匹配会把它当成块尾，于是块尾的 <｜/tool▁calls｜> 就漏到了正文里（实测）。
const OPEN_RE = /<[｜|]\s*tool[▁_ ]*calls[^>]*>/;
const CLOSE_RE = /<[｜|]\s*\/\s*tool[▁_ ]*calls[^>]*>/;
const ANY_TOKEN_RE = /<[｜|][^>]*>/g;         // 收尾时清掉残留的单个特殊 token

// 可能是标记前缀的最大长度，用于流式时"先别急着吐"的尾巴
const HOLD = 24;

function createToolMarkupStripper() {
  let buf = '';
  let inTool = false;
  let hadMarkup = false;

  /** 喂一段增量，返回可以安全显示的文字（可能为空串）。 */
  function push(delta) {
    if (!delta) return '';
    buf += delta;
    let out = '';
    for (;;) {
      if (inTool) {
        const m = buf.match(CLOSE_RE);
        if (!m) {
          // 还没等到结束标记：只留尾巴用于探测，其余丢弃
          if (buf.length > HOLD) buf = buf.slice(-HOLD);
          return out;
        }
        buf = buf.slice(m.index + m[0].length);
        inTool = false;
        continue;
      }
      const m = buf.match(OPEN_RE);
      if (m) {
        hadMarkup = true;
        out += buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        inTool = true;
        continue;
      }
      // 没有标记：可以安全吐出，但保留尾巴（可能是被切断的标记前缀）
      const keep = Math.min(buf.length, HOLD);
      out += buf.slice(0, buf.length - keep);
      buf = buf.slice(buf.length - keep);
      return out;
    }
  }

  /** 流结束：吐出最后一点干净文本；停在工具块里就整段丢弃。 */
  function end() {
    if (inTool) {
      buf = '';
      inTool = false;
      return '';
    }
    const tail = buf.replace(ANY_TOKEN_RE, '');
    buf = '';
    return tail;
  }

  return {
    push,
    end,
    get hadMarkup() { return hadMarkup; },
  };
}

module.exports = { createToolMarkupStripper, OPEN_RE, CLOSE_RE };
