// 重启续跑的判定：这次重启是不是「自动续跑那一轮又被打断」？
//
// 现场事故（2026-11-18 10:56 那次重启）：交接文件停在 phase='resumed' 之后没人清理，
// 下一次重启读到它就把 resumeAttempt 记成 1，reportRestartDone 见 attempt>=1 直接不排队
// 续跑 —— 结果就是「重启完了不回复」，用户在网页上只看到「✅ 工作台已重启完成」。
//
// 判据不能只看 phase，要看"这轮到底是谁发起的"：
// 自动续跑会把原始任务包成一段话（结尾是「原始任务：\n<prompt>」）灌进会话，
// 所以只有当最后一条 user 消息就是那段包装文本（等于或以其结尾）时，
// 才说明当前这轮本身就是续跑轮，才该切断续跑防死循环。
// 用户之后又发了新消息（比如「重启」），最后一条 user 消息就不再以旧 prompt 结尾，
// 这时必须照常续跑。
function isResumeContinuing(prev, lastUserText) {
  if (!prev || prev.phase !== 'resumed') return false;
  const prompt = String(prev.resumePrompt || '').trim();
  if (!prompt) return false;
  const last = String(lastUserText || '').trim();
  if (!last) return false;
  return last === prompt || last.endsWith(prompt);
}

module.exports = { isResumeContinuing };
