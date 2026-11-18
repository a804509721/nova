/* 微信侧纯文本化：微信不渲染 markdown，也收不到图片
 *
 * 实测（2026-11-18）：iLink 的 sendmessage 对 image_item 照样回 message_id，
 * 但用户那头只看到文字 —— 图片这条路走不通（没有媒体上传接口，getuploadurl 返回 ret:-2）。
 * 于是退一步：正文洗成微信读得懂的纯文本，图片变成「[图片] 描述」，
 * 只有公网直链（pollinations 兜底出图时会有）才附链接，本地 /uploads 死链直接丢掉。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { toWeixinText, looksPublic } = require('../apps/shell/src/channels/md-plain');

test('本地图片：不丢死链，只留文字标记', () => {
  const md = '画好了\n\n![一只橘猫](/uploads/img-1.jpg)\n\n喜欢吗？';
  const out = toWeixinText(md);
  assert.match(out, /\[图片\] 一只橘猫/);
  assert.doesNotMatch(out, /\/uploads\//, '手机访问不到本地路径，必须去掉');
  assert.match(out, /喜欢吗/);
});

test('公网图片：标记 + 底部图片链接', () => {
  const url = 'https://image.pollinations.ai/prompt/cat?width=512';
  const out = toWeixinText(`![橘猫](${url})`);
  assert.match(out, /\[图片\] 橘猫/);
  assert.match(out, new RegExp('图片链接：' + url.replace(/[?]/g, '\\?')));
});

test('公网图片去重：同一张图只附一次链接', () => {
  const url = 'https://img.example/a.png';
  const out = toWeixinText(`![a](${url})\n\n再来一遍 ![a](${url})`);
  assert.equal((out.match(/图片链接：/g) || []).length, 1);
});

test('markdown 符号在微信里不显示成原始字符', () => {
  const md = '# 标题\n\n这是 **加粗** 和 *斜体*，还有 `code` 与 ~~删除~~。\n\n> 引用一行\n\n---\n\n```js\nconsole.log(1)\n```';
  const out = toWeixinText(md);
  assert.doesNotMatch(out, /\*\*|~~|```|^#|^>/m);
  assert.match(out, /标题/);
  assert.match(out, /加粗/);
  assert.match(out, /console\.log\(1\)/, '代码内容要保留');
});

test('markdown 链接：保留文字和可点 URL', () => {
  const out = toWeixinText('看[文档](https://example.com/doc)');
  assert.match(out, /看文档 https:\/\/example\.com\/doc/);
});

test('空输入 / 纯空行不炸', () => {
  assert.equal(toWeixinText(''), '');
  assert.equal(toWeixinText(null), '');
  assert.equal(toWeixinText('\n\n\n'), '');
});

test('looksPublic:', () => {
  assert.equal(looksPublic('https://a.example/x.png'), true);
  assert.equal(looksPublic('http://127.0.0.1:53988/uploads/a.png'), false);
  assert.equal(looksPublic('http://localhost/a.png'), false);
  assert.equal(looksPublic('/uploads/a.png'), false);
  assert.equal(looksPublic(''), false);
});
