# 手机配对

## 为什么需要配对

`src/index.js:66` 起，页面里的 `window.NOVA_TOKEN` **只对 loopback 请求注入**——这是对的：
否则谁能连上端口谁就拿到终端和文件读写权限。但副作用是**手机从局域网打开页面，令牌是空的**，
页面看着正常，点什么都 401。

配对解决的问题：手机用自己的**设备令牌**（不是主令牌），一次性领取、单独吊销。

## 流程

```
电脑：侧栏「系统」→ 配对手机 → POST /api/pair/new
      → 6 位码（5 分钟有效、一次性）
手机：打开 http://<电脑IP>:<端口>/m.html?code=XXXXXX → 输码 → POST /api/pair/claim
      → 拿到设备令牌，写进 localStorage['nova.token'] → 进入 /
```

前端取令牌的顺序（`web/js/api.js` 的 `currentToken()`、`web/js/ws.js` 的连接串）：
`window.NOVA_TOKEN` → `localStorage['nova.token']`。所以同一个页面既能本机用，也能手机用。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/pair/new` | 主令牌 | 生成 6 位码，返回 `code / url / expiresAt` |
| POST | `/api/pair/claim` | **无**（公开） | `{code, name}` → `{ok, token, deviceId}` |
| GET | `/api/pair/devices` | 主令牌 | 已配对设备（令牌只给 `abcd…wxyz` 掩码）+ 未过期的码 |
| POST | `/api/pair/revoke` | 主令牌 | `{id}` → 立刻失效（HTTP 401、WS 断开） |
| GET | `/m.html` | **无**（公开） | 手机上输码的页面，单文件、零依赖 |

## 安全约束（都有测试）

- 码 6 位，字母表去掉 `I/O/0/1`（`32^6 ≈ 10^9`），**5 分钟**过期，**一次性**
- 同一码试错 5 次作废；同一 IP 5 分钟内最多 20 次（防爆破），错误码不会连坐正常的码
- 设备令牌 48 hex，落 `data/devices.json`，**目录 0600**；列表接口不返回明文令牌
- 设备上限 20 台，吊销一台能腾名额
- WS 握手同样接受设备令牌（`ws-handler.js`），吊销后连不上

## 验收（真跑）

```bash
# 全链路
NOVA_SHELL_URL=http://127.0.0.1:53988 NOVA_SHELL_TOKEN=<主令牌> \
  node --test tests/pairing.test.js tests/ui-mobile.test.js

# 手机布局（390×844）：横向溢出、抽屉、导航项、点击区
node scripts/ui-measure.js --url http://<电脑IP>:53988 --width 390 --height 844 \
  --token <设备令牌> --assert mobile
```

实测（本机 53993 临时实例 + 真 chromium）：

```
1) 无令牌建码            → 401
2) 有令牌建码            → {"code":"V7DJC5", ..., "url":"http://.../m.html?code=V7DJC5"}
3) 手机用码换令牌（无令牌）→ 200 {"ok":true,"token":"f2b2…","deviceId":"83ab0cdf71a9"}
4) 设备令牌读 /api/conversations → 200
5) 同一码再用一次        → 400 「配对码无效或已过期」
6) 吊销后旧设备          → 401
7) WS 设备令牌握手       → 已连上
8) 390×844              → overflowX=0，抽屉 282px，16 个导航项可见，0 个点击区 <28px
```

## 没做的（说清楚）

- **没有二维码**：仓里没有二维码库，也不想为此引依赖；现在是「显示 6 位码 + 复制地址」。
  要扫码的话下一步接一个 3KB 的 qr 编码实现即可（`POST /api/pair/new` 已经是干净的接口）。
- 没做"上次登录设备名记忆"、没做推送通知。