# Webhook 入口（含签名校验）

## 为什么要有签名

只靠 URL 里的随机令牌，能防"猜到"，防不了**重放**：抓到一次请求（日志、代理、截图）就能反复发，
而且 body 被中间人改掉也看不出来。所以加 HMAC：

```
X-Nova-Timestamp: <毫秒时间戳>
X-Nova-Signature: sha256=<hex(hmac_sha256(secret, "<timestamp>.<原始body>"))>
```

- 时间戳超出 **5 分钟** 直接 401（同一个签名不能长期复用）
- 签名对**原始字节**计算，不是解析后的 JSON（重新序列化会变）
- secret 就是 `data/channels/hooks.json` 里的 `token`

## 拿地址和密钥

```bash
curl -s -H "x-nova-token: $NOVA_TOKEN" "$NOVA_SHELL_URL/api/hooks"
# {"url":"/api/hooks/xxxxxxxx","token":"xxxxxxxx"}
```

## 发一条带签名的消息

```bash
TOK=<上面的 token>
BODY='{"prompt":"磁盘 92%，先看下是谁占了","convId":"可选"}'
TS=$(date +%s%3N)
SIG="sha256=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac "$TOK" -r | cut -d' ' -f1)"

curl -s -X POST "$NOVA_SHELL_URL/api/hooks/$TOK" \
  -H "Content-Type: application/json" \
  -H "X-Nova-Timestamp: $TS" \
  -H "X-Nova-Signature: $SIG" \
  -d "$BODY"
# {"ok":true,"convId":"..."}   ← 立即返回，回复异步落到会话里
```

## 返回码

| 情况 | 响应 |
|---|---|
| 令牌不存在 | `401 {"error":"webhook 令牌无效"}` |
| 缺签名头 / 时间戳超窗 / 签名不匹配 | `401 {"error":"签名校验失败：…"}` |
| body 不是合法 JSON | `400` |
| prompt 为空 | `400 {"ok":false,"error":"prompt 不能为空"}` |
| 正常 | `200 {"ok":true,"convId":"…"}` |

## 临时关掉签名

```bash
NOVA_HOOK_REQUIRE_SIGNATURE=0   # 仅调试用；生产别关
```

## 实现位置

- `apps/shell/src/hooks.js`：`computeSignature` / `verifySignature`（纯函数，可单测）
- `apps/shell/src/http-routes.js`：`/api/hooks/<token>` 分支里读**原始 body** 再校验
- 测试：`tests/hooks-webhook.test.js`（正确签名 / 篡改一个字节即失败 / 超窗拒 / 缺头拒）
