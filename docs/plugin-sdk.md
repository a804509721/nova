# 插件 SDK

写一个 Nova 插件 = 建一个目录，扔两个文件进去。不用改仓库，不用重新编译。

## 目录

```
<dataDir>/plugins/<name>/          # 本机：/home/ubuntu/nova/data/plugins/<name>/
  plugin.json                      # 清单（可选，但建议有）
  index.js                         # 入口
  README.md                        # 随便
```

仓内自带的插件在 `apps/shell/plugins/`（`cron` / `tasks` / `longrun` / `proxies`）。
**同名时用户目录的版本覆盖仓内版本**——想改别人的插件，拷到自己目录里改就行。

## 生成骨架

```bash
curl -s -X POST -H "x-nova-token: $NOVA_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"my-plugin"}' "$NOVA_SHELL_URL/api/plugins/scaffold"
# {"ok":true,"dir":".../data/plugins/my-plugin","files":["plugin.json","index.js","README.md"]}

curl -s -X POST -H "x-nova-token: $NOVA_TOKEN" "$NOVA_SHELL_URL/api/plugins/reload"
```

骨架里已经带一条 `/api/my-plugin/ping` 路由，reload 完就能 `curl` 通。

## 一个最小插件

```js
// <dataDir>/plugins/my-plugin/index.js
const { definePlugin, route } = require('nova-plugin-sdk');

module.exports = definePlugin({
  name: 'my-plugin',            // 必须和目录名一致
  version: '0.1.0',
  desc: '干什么的，一句话',
  depends: ['tasks'],           // 可选：依赖的插件名，会先 init
  routes: [
    route('GET', '/api/my-plugin/ping', (req, res, kit) => kit.json(res, 200, { ok: true })),
  ],
  wsTypes: {                     // 可选：接 WebSocket 消息类型
    'my-plugin:hello': (msg, ws, kit) => kit.broadcast({ type: 'my-plugin:hi' }),
  },
  init(ctx) {                    // 可选；返回的对象进 registry，别的插件用 ctx.plugins['my-plugin'] 拿
    return { dispose() { /* 清理定时器/连接，reload 时会被调用 */ } };
  },
});
```

`require('nova-plugin-sdk')` 能直接用的原因：加载器会在 `<dataDir>/plugins/node_modules/nova-plugin-sdk`
放一个一行垫片，指向仓内的 `apps/shell/src/plugin-sdk.js`。所以**别在自己的插件目录里手写这个垫片**。

## ctx 里有什么

`init(ctx)` 与路由 handler 的 `kit` 都是核心服务：`config / store / storeV2 / models / skills / agents /
commands / integrations / mcp / llm / broadcast / plugins（其它插件的 api）/ sdk`。

路由 kit 额外带 `json(res, code, obj)`、`readBody(req)`、`qp(url)`。

## 坏插件不会拖垮工作台

四道闸，每一道都只记一条失败，其它插件照常加载：

| 阶段 | 什么情况 | 结果 |
|---|---|---|
| `manifest` | `plugin.json` 非法 JSON / name 与目录名不一致 / 目录名不合法 | 跳过该插件 |
| `require` | `index.js` 语法错、`require` 时抛错 | 跳过该插件 |
| `validate` | `routes` 不是数组、`handler` 不是函数、`wsTypes` 值不是函数 | 跳过该插件 |
| `init` | `init` 抛错、返回的 Promise reject、**5 秒超时** | 跳过该插件 |
| `runtime` | 定时器/回调里抛出没人接的异常 | 记进账本，**进程继续跑** |

查账本：

```bash
curl -s -H "x-nova-token: $NOVA_TOKEN" "$NOVA_SHELL_URL/api/plugins/status" | jq
# { roots:[{kind:"builtin",dir:...},{kind:"user",dir:...}],
#   loaded:[{name,version,kind,dir}], routes: 9,
#   failures:[{name:"bad",stage:"require",error:"...",at:"..."}] }
```

`runtime` 那条护栏只认领"栈里出现插件目录"的异常。核心代码自己的异常仍然按原行为处理（不改 exitCode = 0
掩盖 bug，不把崩溃吞掉）。

## 依赖与顺序

`depends: ['tasks']` 会被拓扑排序，保证被依赖的先 `init`。依赖不存在 → 记一条失败并跳过该插件，
不会连坐。

## 禁用

```bash
curl -s -X POST -H "x-nova-token: $NOVA_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"my-plugin","enabled":false}' "$NOVA_SHELL_URL/api/plugins/my-plugin"
```

## 实现位置

- `apps/shell/src/plugin-sdk.js`：`definePlugin` / `validateManifest` / `scaffold` / `ensureSdkShim` / `classifyCrash`
- `apps/shell/src/plugin-loader.js`：多根扫描、拓扑、失败账本、崩溃护栏
- `apps/shell/src/http-routes.js`：`/api/plugins`、`/api/plugins/status`、`/api/plugins/scaffold`、`/api/plugins/reload`
- 测试：`tests/plugin-sdk.test.js`（13 例，含"定时器抛异常子进程仍存活"的真跑用例）
