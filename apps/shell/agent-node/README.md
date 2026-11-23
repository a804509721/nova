# Nova 远程 Agent 节点

让 Nova 能指挥分布在不同机器上的 agent。节点跑在任意一台装了 Hermes/Codex 的机器上，连回 Nova 控制中心，Nova 把任务派过来、节点在本机执行并实时流式回报。

## 架构

```
前端 ──WS──▶ Nova 控制中心 ──本机──▶ spawn hermes/codex
                        └──WS(/node-ws)──▶ 节点A (远程机器1)
                                          └──▶ 节点B (远程机器2)
```

- 节点 **主动连** Nova（Nova 是 WS server，节点是 client），节点只需知道 Nova 的地址即可，Nova 无需预先知道节点 IP。
- Nova 把「本机 spawn」和「远程节点」统一成同一个 agent 调度接口，前端无感知。

## 部署（远程机器）

1. 拷贝本目录到目标机器
2. 配置环境变量
   ```bash
   cp .env.example .env
   vim .env   # 填 NOVA_CENTER_URL / NOVA_NODE_TOKEN / NODE_ID 等
   ```
3. 安装依赖并启动
   ```bash
   npm install
   node server.js
   ```
   或用 pm2 守护：`pm2 start server.js --name agent-node`

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| NOVA_CENTER_URL | Nova 地址（WS），**必须填** | ws://127.0.0.1:53888/node-ws |
| NOVA_NODE_TOKEN | 节点令牌，**必须填**，与控制中心的 `NOVA_NODE_TOKEN` 同值（不是网页主令牌） | 空 |
| NODE_ID | 节点唯一 id | node-1 |
| NODE_NAME | 显示名 | 远程节点1 |
| HERMES_BIN | hermes 路径 | hermes（PATH 中查找，或填目标机器实际路径） |
| CODEX_BIN | codex 路径 | codex |
| OPENCLAW_BIN | openclaw 路径 | openclaw |
| WORKDIR | 本节点工作目录 | 当前目录 |

## 支持三种执行后端（按机器实际安装取舍）

节点能本机执行三种 agent，`openclaw`/`codex`/`hermes` 都注册给 Nova，前端模型选择器里选哪个就跑哪个：

- **hermes**：`chat --query-file <临时文件> --format stream-json --quiet`——prompt 走文件（中文/引号零转义），事件是结构化 JSONL，**工具调用会作为卡片回传到控制中心**（不是一行日志）。
- **codex**：`codex exec --json ...`，argv 直起（不经 `/bin/sh`），同样回传结构化工具卡。
- **openclaw**（你的个人 AI 助手）：`openclaw agent exec --json --cwd <WORKDIR> <prompt>`。注意 openclaw 是**执行完一次性输出**（非逐 token 流式），`--json` 拿稳定 envelope 里的 `final`/`payloads` 文本。前提是那台机器已装好 openclaw 并完成 onboarding（有可用模型配置）。

> 节点里的 `lib/streams.js` 与主仓 `apps/shell/src/agents/exec.js` 是**故意重复**的两份实现：
> 本目录要能整包拷到别的机器上跑，不能依赖主仓路径。两份行为一致性由
> `tests/stream-parity.test.js` 逐函数对比守卫——改一侧必须同步另一侧，否则测试会红。

如果某台机器只装了其中一种，把 `NODE_AGENTS` 里没装的条目删掉，避免白注册。

## Nova 侧配置

在 Nova `models.json` 里加一个 `type:'node'` 的 agent，指向节点 id：

```json
{
  "id": "remotenode",
  "name": "远程节点1",
  "type": "node",
  "nodeId": "node-1",
  "group": "节点",
  "canChat": false,
  "canAgent": true
}
```

节点注册后，前端模型选择器即可选它干活。