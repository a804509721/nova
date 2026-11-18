// ============================================================
// 文本渠道的「交互提示」桥（审批 / ask_user）
//
// 问题（2026-11-19 现场）：微信通道用一个假 ws 接 agent 的事件流，
// 但它的 send() 只认 delta/summary/error/usage/done——**approval 和 askUser 被直接丢掉**。
// 结果：钩子/危险命令要审批时，微信里什么都收不到，两分钟超时后按「拒绝」处理。
// 用户看到的现象是「我没拒绝，但命令被拒了」。
//
// 这里补两口：
//   1) createVirtualWs：把 approval / askUser 事件回调出去，渠道负责转成文字；
//   2) parseApprovalAnswer：把用户回的「1 / 同意 / 0」解析成审批结果。
// ============================================================

// 用户回什么算「允许一次 / 本会话 / 永久 / 拒绝」
const ALLOW_ONCE = /^(1|y|yes|ok|允许|同意|批准|可以|行|allow)$/i;
const ALLOW_SESSION = /^(2|本会话|本会话允许|session)$/i;
const ALLOW_ALWAYS = /^(3|永久|永久允许|总是|always)$/i;
const DENY = /^(0|n|no|拒绝|不行|不要|取消|deny|cancel)$/i;

function parseApprovalAnswer(raw) {
  const t = String(raw || '').trim().replace(/[。.!！]$/, '');
  if (!t || t.length > 20) return { handled: false };
  if (ALLOW_ALWAYS.test(t)) return { handled: true, allow: true, scope: 'always' };
  if (ALLOW_SESSION.test(t)) return { handled: true, allow: true, scope: 'session' };
  if (ALLOW_ONCE.test(t)) return { handled: true, allow: true, scope: 'once' };
  if (DENY.test(t)) return { handled: true, allow: false, scope: 'once' };
  return { handled: false };
}

function formatApprovalPrompt(ev) {
  const cmd = String((ev && (ev.prompt || ev.command)) || '').slice(0, 300);
  const reason = (ev && ev.reason) ? '\n原因：' + ev.reason : '';
  const wait = ev && ev.timeoutMs ? Math.round(ev.timeoutMs / 1000) + ' 秒内不回复就按拒绝处理' : '';
  return '⚠️ 需要你确认才能继续' + reason + '\n\n' + cmd + '\n\n'
    + '回复数字：1 允许一次 · 2 本会话允许 · 3 永久允许 · 0 拒绝'
    + (wait ? '\n（' + wait + '）' : '');
}

function formatAskPrompt(ev) {
  const q = String((ev && (ev.question || ev.prompt)) || '需要你确认');
  const opts = Array.isArray(ev && ev.options) ? ev.options : [];
  return '❓ ' + q + (opts.length ? '\n\n' + opts.map((o, i) => (i + 1) + '. ' + o).join('\n') + '\n\n直接回复内容，或回复序号' : '');
}

// 假 ws：agent 的 safeSend 只要求 readyState + send()。
// __virtual/__channel 让 agent-service 把带 convId 的事件按广播发出去。
function createVirtualWs({ convId, channel = 'text', onText, onUsage, onDone, onError, onApproval, onAskUser }) {
  return {
    readyState: 1,
    __virtual: true,
    __channel: channel,
    send(raw) {
      let ev;
      try { ev = JSON.parse(raw); } catch { return; }
      if (ev.convId && ev.convId !== convId) return;
      switch (ev.type) {
        case 'delta':
          if (ev.text && onText) onText(ev.text);
          break;
        case 'summary':
          if (ev.text && onText) onText((onText.needsBreak ? '\n\n' : '') + ev.text);
          break;
        case 'usage':
          if (onUsage) onUsage(ev.data || ev);
          break;
        case 'error':
          if (onError) onError(ev.text || '未知错误');
          break;
        case 'done':
          if (onDone) onDone(ev);
          break;
        case 'approval':
          if (onApproval) onApproval(ev);
          break;
        case 'askUser':
          if (onAskUser) onAskUser(ev);
          break;
        default:
          break;
      }
    },
  };
}

module.exports = { parseApprovalAnswer, formatApprovalPrompt, formatAskPrompt, createVirtualWs };