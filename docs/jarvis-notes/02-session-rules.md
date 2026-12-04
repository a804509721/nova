# S2 · 会话与规则装配（jarvis session_manager.py / rules_manager.py）

> 只回答计划文件第五节定的三个问题。源码：`refs/jarvis/src/jarvis/jarvis_agent/session_manager.py`（1472 行）、
> `rules_manager.py`（1193 行）、`__init__.py`（装配点）。
> 结论已落到 kernel：`core/session_state.py` + `core/session.py`（见文末「我做了什么」）。

---

## 一、它怎么做的

### 1. 会话边界：进程内的对象 + 按名字的快照文件

一个 `SessionManager` 实例（`session_manager.py:25`）就是一次会话的**内存态**：

- `conversation_history`：消息列表，唯一的对话真相；
- `user_data`：`dict`，长期偏好/路径这类跨会话的东西（`__init__.py:1163` 序列化、
  `:1308` 恢复时读回 `session_manager_state["user_data"]`）；
- `agent_runtime`：轮次计数、运行时开关，纯进程态。

存盘不是「一条会话一行」，而是**快照文件**：
`f"{session_name}_saved_session_{agent_name}_{timestamp}.json"`（`:28` 附近）。
同一个会话名下可以有多份不同时间的快照，恢复时挑一份整体 rehydrate 回实例。

### 2. 分层：靠「文件分区」，不是靠内存分层

关键发现：一个会话不是单个 JSON，而是**主文件 + 四类辅助文件**（`_cleanup_old_sessions`，`:462-500`）：

| 文件 | 装什么 | 生命周期 |
|---|---|---|
| `<name>_saved_session_*.json` | 对话历史 + `user_data` | 会话级快照 |
| `*_state.json` | 运行状态 | 进程/任务态 |
| `*_tasklist.json` | 任务清单 | 任务态 |
| `*_commit.json` | 本轮改了什么 | 任务态 |
| `*_codeagent.json` | 子代理的上下文 | 子任务态 |

所以它的"分层"是**落盘分区**：主快照只装"要对人可见的历史"，易变的运行态各自单文件，
坏一个不影响主文件能读。缺点是层与层之间没有迁移语义——一个值想从"任务态"变"长期态"，
只能改代码里的存放位置。

### 3. 持久化边界与淘汰：**数量裁剪，没有 TTL**

`_cleanup_old_sessions` 的实际规则（`:470-480`）：

- 扫会话目录，跳过四类辅助文件，按文件名里的时间戳**降序**排；
- **超过 10 份就删最旧的**，删主文件时连同它的四个辅助文件一起删；
- 删失败只打一行警告，不影响保存主流程。

注意它**没有**时间维度的过期（没有"7 天前的会话作废"），也没有逐键淘汰。
契约就一句：最近 10 份快照可用，更早的找不回来。

### 4. 规则装配时机：启动装索引、任务开始挑、每轮拼全文

三处，缺一不可：

1. **启动**（`__init__.py:547`）：`load_all_rules(...)` 从配置目录一次性装载全部规则文件，
   建索引（名字/分类/优先级/tags），常驻内存。
2. **任务开始**（`__init__.py:2435`）：`select_rule_by_task(task_description)` ——
   把规则**索引**拼成 `<available_rules>[0] name (cat, priority, tags)...</available_rules>`，
   让一个便宜模型挑编号，命中的设进 active 集合。
3. **每轮构造 prompt**（`__init__.py:2169`）：`get_active_rules_content()` 把 active 规则的
   **全文**拼进 system prompt。

也就是说：**全量规则全文不常驻 prompt**，常驻的只有索引；激活一次，之后每轮才拼正文。

---

## 二、为什么这么设计

- **文件快照而非 DB**：jarvis 是 CLI/桌面形态，一次会话就是一个可拷走、可人肉检查的 JSON。
  调试时直接看文件比查库快；代价是并发写、原子性全靠命名约定。
- **辅助文件拆开**：`_state/_tasklist/_commit/_codeagent` 都是**高频改写**的，
  混在会话主文件里意味着每次工具调用都重写整个对话历史。拆开后主文件只在对话推进时写。
- **保留 10 份**：给"回退到上一次尝试"留窗口，又不让目录无限膨胀；比 TTL 简单且行为可预测
  （文件时间戳就是排序键，不依赖任何元数据）。
- **规则按任务挑**：规则库会长到几十上百条，全塞 prompt 既贵又互相干扰；
  用便宜模型做一次"挑题"，把成本压到一次调用，收益是每轮 prompt 干净。
- **索引常驻 + 全文按需**：索引小（一行一条），全文大；如果每轮都重新选，
  同一任务里规则会抖动，所以 active 集合在任务内保持稳定。

---

## 三、我和它差在哪（以及本轮落了什么）

| 维度 | jarvis | nova（本轮后） |
|---|---|---|
| 分层载体 | 按文件名分区（主快照 + 4 辅助文件） | 内存对象三层 `Scope.TURN/TASK/DURABLE`，只有持久层进快照 |
| 迁移语义 | 无，改值只能改代码里的存放位置 | 有 `promote()` / `end_task(promote={k: Scope.DURABLE})` 显式升降层 |
| 淘汰 | 数量：留 10 份快照 | 双维度：per-scope 条数上限（淘汰最久未更新）+ 逐条 TTL |
| 单轮态 | 无独立概念，混在 state 文件里 | `begin_turn()/end_turn()` 强制清空，**永不落盘** |
| 规则装配 | 启动装索引 → 任务初挑一次 → 每轮拼 active 全文 | 同机制已在 `agent_loop.py:1135` 接线（`select_rules_for_task(..., max_rules=3)`，无 provider 时回退关键词） |

**本轮真落进 kernel 的改动**：

- 新增 `kernel/nova_kernel/core/session_state.py`（252 行）：三层状态 + 读时近层覆盖远层 +
  `promote/end_task(promote)/prune/snapshot/restore`，`snapshot()` 结构性排除 TURN 层。
- `core/session.py`：`SessionManager.state` 接入；`save()` 把 `state.snapshot()` 并入
  `metadata["session_state"]`，`resume()` 从 metadata 恢复。
- 测试：`kernel/tests/test_session_state.py` 18 个用例全过（零依赖，`.venv/bin/python` 直跑）；
  接线冒烟实测——TASK/DURABLE 值存取往返成功，TURN 值恢复后为 None。

**尾巴已补（2026-12-04，同日收口）**：

- TASK 层的开关不再靠调用方手搓：`session_state.sync_plan_to_task_state(state, steps)`
  是纯函数（好测），`agent_loop` 在 `update_plan` 钩子里转发调用。契约三条：首份清单
  `begin_task(首个标题)`；每份清单刷新 `plan` 与 `current_step`（断点就靠这个）；清单
  全部 completed → `end_task()` 清空，不留跨任务残渣。
- TURN 层挂在请求边界：`acp_server` 每次请求 `begin_turn()`，收尾 `end_turn()`。
  TURN 永不出库，异常残留由下一次 `begin_turn` 自然清掉 —— 所以不必为它加 finally。
- **顺手修掉一个真坑**：`_handle_chat` 原来直接 `self._session_store.save(...)`，
  绕过了 `SessionManager`，于是上一轮接的 `state.snapshot()` 压根没进 metadata。
  改成统一的 `SessionManager.save_for(sid, ...)`（新增，先对齐 current_session_id 再 save）。
  教训：接了新能力要顺着**所有**调用路径查一遍，只改 manager 自己的 save 是假的。
- **同一个坑踩了第二次，连带修掉**：两条恢复路径（`_handle_chat` 与流式）都直接
  `_session_store.load(sid)`，同样绕过 manager —— 上一轮接的 `state.restore()` 同样没生效。
  现已在两处 resume 后显式 `state.restore(metadata.get("session_state"))`，且顺序在
  `begin_turn()` 之前（先接回 TASK/DURABLE，再开新 turn）。
- 迭代检查点（`index=False` 那条高频保存）也带了 `session_state`：崩溃重启后任务断点不丢。
- 测试：`test_session_state.py` 22/22（新增 4 条 plan 联动）；端到端冒烟 save_for→resume
  实证三层往返、TURN 为 None；identity×2 / retrieval / prompt_tiers / lifecycle 全绿。
