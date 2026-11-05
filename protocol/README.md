# 协议契约

外壳（Node）和内核（Python）之间**只有这一份契约**。两边任何改动都要先改这里，
再改实现，否则会出现「界面明明连着，却收不到事件」这种最难查的问题。

- 传输：子进程的 stdin / stdout，一行一条 JSON，**JSON-RPC 2.0**
- 编码：UTF-8（外壳 spawn 时必须带 `PYTHONIOENCODING=utf-8`）
- 生命周期：外壳按 `工作区 + 模型` 复用一个常驻内核进程；进程退出后自动摘除重建
- 进程 cwd：等于工作区。内核的 `workspace="."` 因此指向项目目录

## 请求方法

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `initialize` | `{clientInfo}` | `{protocolVersion, serverInfo, capabilities}` | 握手，每个进程一次 |
| `tools/list` | `{}` | `{tools:[{name,description,inputSchema}]}` | 列出内核工具 |
| `chat/send` | `{message, model, autoApprove, sessionId?}` | `{content, sessionId, usage}` | 一次性返回，**不发通知**（调试用） |
| `chat/stream` | `{message, model, autoApprove, sessionId?, denyPatterns?}` | `{streamId}` | 立即返回，后续靠通知推进 |
| `chat/cancel` | `{streamId}` | `{cancelled}` | 中断一路流 |

`denyPatterns` 是正则数组。命中后内核的审批回调直接拒绝这次工具调用，
模型收到 `User denied this action.`，命令**不会执行**。

## 通知（内核 → 外壳，无 id）

| 通知 | payload | 外壳怎么用 |
|---|---|---|
| `chat/streamChunk` | `{streamId, delta}` | 追加到气泡，实现打字机效果 |
| `chat/toolCall` | `{streamId, id, name, arguments}` | 显示「▸ read_file …」 |
| `chat/toolResult` | `{streamId, id, name, content, is_error}` | 显示「↳ 结果」；`content` 里可能带 `[校验]` / `[影响面]` 段 |
| `chat/streamDone` | `{streamId, sessionId, usage}` | 收尾，记住 `sessionId` 供多轮续聊 |
| `chat/streamError` | `{streamId, error}` | 报错收尾 |

`streamId` 必须校验：同一个内核进程可能同时跑多路流，串流会把 A 会话的字打到 B 会话里。

## 反向请求（内核 → 外壳）

审批不是通知，而是**内核主动发起、带 `id` 的 JSON-RPC 请求**，外壳必须回 `result`：

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `chat/approvalRequest` | `{tool, arguments, hit, streamId}` | `bool` | 命中危险规则时询问外壳；`true` 放行，`false` 拒绝 |

- 内核侧实现：`kernel/nova_kernel/core/acp_server.py`（`_request_approval`），超时 120s 或外壳声明不支持时**一律按拒绝处理**。
- 外壳侧实现：`apps/shell/src/agents/nova-kernel.adapter.js` 的 `onServerRequest`。
- `hit` 是命中的规则描述，用于审批卡片展示；`streamId` 用于把审批归到正确的流。
- 契约定义在 `events.json` 的 `reverseRequests` 段。改动协议时这一段和 `notifications` 同样不能漏。

## 编辑后校验的文本约定

`chat/toolResult.content` 在写文件成功后可能追加两段，外壳可以原样透传，也可以单独高亮：

```
[校验] 语法通过：src/app.py
[影响面] 下游文件 2 个：main.py, tests/test_app.py
[影响面] 风险等级：high
```

- `[校验] 语法错误（必须修）` 出现时，说明模型得自己修，不需要人工介入
- 影响面只是提示，不阻塞流程

## 改协议的正确顺序

1. 改本目录的 `events.json`
2. 改内核 `nova-kernel/core/acp_server.py`
3. 改外壳 `apps/shell/src/agents/*.adapter.js`
4. 用 `node start.js --no-open` 起服务，真跑一次改文件任务，确认通知都到了
