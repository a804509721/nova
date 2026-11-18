# 协议契约

外壳（Node）和内核（Python）之间**只有这一份契约**。两边任何改动都要先改这里，
再改实现，否则会出现「界面明明连着，却收不到事件」这种最难查的问题。

- 传输：子进程的 stdin / stdout，一行一条 JSON，**JSON-RPC 2.0**
- 编码：UTF-8（外壳 spawn 时必须带 `PYTHONIOENCODING=utf-8`）
- 生命周期：外壳按 `工作区 + 模型` 复用一个常驻内核进程；进程退出后自动摘除重建
- 进程 cwd：等于工作区。内核的 `workspace="."` 因此指向项目目录

机器可读的版本是同目录的 `events.json`，**它才是权威**。本文件是给人看的说明。
`tests/protocol-contract.test.js` 会做双向对账：契约里写的内核必须实现，
内核真发的契约必须登记，适配器处理的必须真有人发——任一侧多出来都算红。
所以漏改文档会红，改了代码忘登记也会红。

## 请求方法

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `initialize` | `{clientInfo}` | `{protocolVersion, serverInfo, capabilities}` | 握手，每个进程一次 |
| `shutdown` | `{}` | `{}` | 优雅退出；不发就直接 kill |
| `tools/list` | `{}` | `{tools:[{name,description,inputSchema}]}` | 列出内核工具 |
| `tools/call` | `{name, arguments}` | `{content, is_error}` | 直接执行单个工具（调试/脚本用） |
| `chat/send` | `{message, model, autoApprove, sessionId?}` | `{content, sessionId, usage}` | 一次性返回，**不发通知**（调试用） |
| `chat/stream` | `{message, model, autoApprove, sessionId?, denyPatterns?, approvalMode?, images?}` | `{streamId, sessionId}` | 立即返回，后续靠通知推进 |
| `chat/cancel` | `{streamId}` | `{cancelled}` | 中断一路流 |

`chat/stream` 的 `sessionId` 在同步应答里就返回——会话在 run 开始前已落盘，
所以长任务中途崩溃，外壳能凭它续跑，不至于丢掉几十轮工具进度。

`denyPatterns` 是正则数组。命中后内核的审批回调直接拒绝这次工具调用，
模型收到 `User denied this action.`，命令**不会执行**。

## 通知（内核 → 外壳，无 id）

| 通知 | payload | 外壳怎么用 |
|---|---|---|
| `chat/streamChunk` | `{streamId, delta}` | 追加到气泡，实现打字机效果 |
| `chat/toolCall` | `{streamId, id, name, arguments, at}` | 显示「▸ read_file …」 |
| `chat/toolResult` | `{streamId, id, name, content, is_error, at, status}` | 显示「↳ 结果」；`content` 里可能带 `[校验]` / `[影响面]` 段 |
| `chat/toolRetry` | `{streamId, name, attempt, max_retries, error, at}` | 显示「⚠ 失败，自动重试 (1/3)」——否则用户以为卡死 |
| `chat/notice` | `{streamId, text, at}` | 运行级提示（模型请求失败后重试等），**只进运行日志，不进回答正文** |
| `chat/thinking` | `{streamId, seconds, chars}` | 推理模型的思考心跳，喂看门狗，别把它当卡死杀掉 |
| `chat/plan` | `{streamId, steps}` | `update_plan` 的计划清单快照 → 计划卡片 + 事件流留痕 |
| `chat/completionVerdict` | `{streamId, verdict, wroteFiles, ranCommands, toolErrors, reason}` | 内核自己数出来的结论，见下节 |
| `chat/streamDone` | `{streamId, fullText, sessionId, usage, verdict}` | 收尾，记住 `sessionId` 供多轮续聊；`verdict` 是兜底副本 |
| `chat/streamError` | `{streamId, error}` | 报错收尾 |

`streamId` 必须校验：同一个内核进程可能同时跑多路流，串流会把 A 会话的字打到 B 会话里。

## 结论（verdict）：只认内核数出来的证据

模型在正文里写「已修改完毕」不算数。内核在收尾前按自己记的账给出结论：

| verdict | 含义 |
|---|---|
| `verified` | 有文件真落盘，或有命令真执行成功 |
| `claimed` | 只读/只聊，工作区零改动——模型说做了也只能算声称 |
| `incomplete` | 动过但失败，或写一半，需要人看一眼 |

字段是 `wroteFiles` / `ranCommands` / `toolErrors`（都是整数）加一句 `reason`。
只统计 `is_error=false` 的结果——工具自己报错时文件到底写没写进去是未知的，
不能算作已改动。

外壳侧的 `completion-gate.js` 是**另一层**，拿 git 真值复核工作区变没变。
两层互不替代：内核这层回答「我动过什么」，git 那层回答「工作区实际变了没有」。

## 反向请求（内核 → 外壳）

审批不是通知，而是**内核主动发起、带 `id` 的 JSON-RPC 请求**，外壳必须回 `result`：

| 方法 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `chat/approvalRequest` | `{tool, arguments, hit, streamId}` | `bool` | 命中危险规则时询问外壳；`true` 放行，`false` 拒绝 |
| `chat/userInputRequest` | `{question, secret, options, streamId}` | `string` | `ask_user` 工具的反向通道；`secret=true` 时外壳必须走密码输入且不回显 |

- 内核侧实现：`kernel/nova_kernel/core/acp_server.py`（`_request_approval` / `_request_user_input`），超时 120s 或外壳声明不支持时**一律按拒绝处理**。
- 外壳侧实现：`apps/shell/src/agents/nova-kernel.adapter.js` 的 `onServerRequest`。
- `hit` 是命中的规则描述，用于审批卡片展示；`streamId` 用于把审批归到正确的流。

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
4. `node --test tests/protocol-contract.test.js` 双向对账必须绿
5. 用 `node start.js --no-open` 起服务，真跑一次改文件任务，确认通知都到了
