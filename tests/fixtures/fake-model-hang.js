// 假模型端点：接受请求后永远不回，用来制造"任务正在跑"的现场
const http = require('http');
const srv = http.createServer((req, res) => {
  if (req.url && req.url.includes('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen3.8-27b-unc', object: 'model' }] }));
    return;
  }
  // 收下请求，什么都不回（连接保持）
  req.on('data', () => {});
});
srv.keepAliveTimeout = 0;
srv.listen(8080, '127.0.0.1', () => console.log('[fake-model] listening 8080'));
setTimeout(() => {}, 1e9);
