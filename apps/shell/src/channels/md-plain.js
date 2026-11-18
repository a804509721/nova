// 微信侧文本化：微信客户端不渲染 markdown，也不收我们的 image_item。
//
// 实测结论（2026-11-18）：iLink 的 sendmessage 接受 image_item 但微信端只显示文字，
// 服务端还照样回 message_id —— 也就是说这条路走不通，图片发不出去。
// 所以退一步：把 markdown 洗成微信里读得懂的纯文本，图片转成「[图片] 描述」，
// 有公网直链（pollinations 兜底出图时会有）就把链接留在下一行，点开能看。
//
// 这个模块纯字符串处理，不依赖 DOM / 网络，直接单测。

const IMG_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

function looksPublic(url) {
  return /^https?:\/\//i.test(String(url || '')) && !/^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])/i.test(url);
}

function tidy(text) {
  return String(text || '')
    // 代码块围栏去掉，内容保留
    .replace(/```[a-zA-Z0-9_+-]*\n?/g, '')
    // 行内代码
    .replace(/`([^`\n]+)`/g, '$1')
    // 标题 / 引用 / 分隔线
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}([-*_])\1{2,}\s*$/gm, '')
    // 加粗 / 斜体 / 删除线
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,，。]|$)/g, '$1$2')
    .replace(/~~([^~\n]+)~~/g, '$1')
    // 连续空行收成一行
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * markdown → 微信可读纯文本
 * @param {string} md 模型输出
 * @returns {string}
 */
function toWeixinText(md) {
  let out = String(md || '');
  const keptLinks = [];
  // 图片：转成「[图片] 描述」；有公网直链就记下来，收尾时附在后面
  out = out.replace(IMG_RE, (m, alt, url) => {
    const label = (alt || '').trim();
    if (looksPublic(url)) {
      keptLinks.push(url);
      return `[图片]${label ? ' ' + label : ''}`;
    }
    // 本地 /uploads/… 手机访问不到，别把死链丢给用户
    return `[图片]${label ? ' ' + label : ''}`;
  });
  // 普通 markdown 链接：只保留文字和 URL（微信会自动识别）
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, text, url) => `${text} ${url}`);
  out = tidy(out);
  if (keptLinks.length) {
    out += '\n\n' + Array.from(new Set(keptLinks)).map((u) => '图片链接：' + u).join('\n');
  }
  return out;
}

module.exports = { toWeixinText, looksPublic, tidy };
