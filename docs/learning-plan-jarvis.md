# 长跑计划：把 Jarvis 的骨架学进 kernel

> 立项：2026-12-04 · 执行人：Nova · 验收：陛下
> 台账：`docs/goals.md` G3 · 笔记目录：`docs/jarvis-notes/`
> 底本：`/home/ubuntu/refs/jarvis/src/jarvis`（277 文件 / 11.5 万行）
> 我方：`kernel/nova_kernel`（84 文件 / 2.6 万行）

---

## 一、这个长跑到底在干什么

不是"读书",是**把别人的结构拆开，长到自己身上**。

差距不在功能数量，在结构：

| | Jarvis | Nova |
|---|---|---|
| 代码量 | 115k 行 / 28 个顶层模块 | 26k 行 / 单层 core |
| 代码理解 | `code_analyzer`：影响面、上下文推荐、diff 可视化 | grep + 人肉判断 |
| 符号级查询 | `jarvis_lsp`：真 LSP daemon | 无，只能 grep |
| 安全 | `jarvis_sec`：检查器 + 聚类 + 验证 + workflow | 一张危险命令名单 |
| 记忆 | `memory_organizer` + `smart_retrieval` 排序 | 2-gram 关键词 + 命中计数 |
| 规则 | `rules_index` 可检索 | skills 全量注入索引 |

**纪律（违反即算没做）：**
1. 不抄代码。每阶段只带走"结构 + 为什么不这么写会疼"，落地必须是自己重写的一版。
2. 不搬功能。每阶段必须落进 kernel 一处**可验证的改动**（有测试或 demo 能跑），否则本阶段不算完成。
3. 不贪多。一个阶段没验收不开始下一个。
4. 每阶段笔记 ≤ 300 行，只写三样：它怎么做的 / 为什么这么做 / 我和它差在哪。

---

## 二、阶段表

| # | 阶段 | 读什么（行数） | 落进 kernel 的改动 | 验收标准 | 状态 |
|---|---|---|---|---|---|
| S1 | 主循环测绘 | `jarvis_agent/run_loop.py`(908) `jarvis_agent/__init__.py`(2629) | 画出流水线图 + 差异清单 | ✅ 笔记 `docs/jarvis-notes/01-agent-loop.md`，差异 6 条 | 已完成 2026-12-04 |
| S2 | 会话与规则装配 | `session_manager.py`(1472) `rules_manager.py`(1193) | 会话状态分层（临时/任务/长期），规则按任务类型装配 | 单元测试覆盖分层迁移 | ✅ 2026-12-04（笔记 `docs/jarvis-notes/02-session-rules.md`；分层已进 kernel，见下） |
| S3 | 记忆检索升级 | `memory_organizer.py`(726) `smart_retrieval.py`(663) | 检索从 2-gram 命中改成排序（时效+命中率+优先级+相关性门） | 20 条真实提问对照表：hit@5 0.522→0.783 | ✅ 2026-12-04（`docs/jarvis-notes/03-memory-ranking.md`） |
| S4 | 改前算影响面 | `code_analyzer/impact_analyzer.py`(859) `context_manager.py`(650) | 改文件前自动算引用面 + 相关测试，输出给模型 | 对 kernel 自身跑一次，报出真实影响文件 | ✅ 2026-12-04（笔记 `docs/jarvis-notes/04-impact-analysis.md`；传递闭包 + 入口识别 + CLI 已进 kernel） |
| S5 | 符号级查询 | `jarvis_lsp/daemon.py`(1432) `server_manager.py`(554) | 接 pyright LSP：定义/引用查询，替代 grep 猜 | 同一问题 grep 与 LSP 结果对比，LSP 更准的用例 ≥3 | ✅ 2026-12-04（LSP 已内联进 `symbols.py`：`close` 同名 6 份 → AST 19 假阳 / LSP 精确 0 与 7 分开；4 个对照用例一致；诊断已接） |
| S6 | 命令风险分级 | `jarvis_sec/workflow.py`(749) `verification.py`(1075) | 危险命令从"名单匹配"改成分级（不可逆/影响面/可回滚） | 20 条真实命令分级表，误判 ≤2 | 未开始 |
| S7 | 规则索引 | `jarvis_rules_index/core.py`(200) | skills 索引可检索，不再全量注入 | 注入 token 下降 ≥30%，命中率不掉 | 未开始 |
| S8 | 多入口统一 | `jarvis_web_gateway/app.py`(4010) `platform_manager/`(?) | Web/微信/CLI 共用同一会话状态机 | 两个入口同一会话可续 | 未开始 |

节奏：一阶段 1–2 周，总量约 10–12 周。每阶段收尾 = 一次 commit + 一份笔记 + 台账状态更新。

---

## 三、每轮醒来怎么接上

1. 读本文件的阶段表，找第一个「未开始」或「进行中」。
2. 读 `docs/goals.md` 的 G3 段确认有没有上次留下的断点。
3. 有断点接断点；没有就从该阶段的第一步开始，**不重读已读完的文件**。
4. 阶段验收后立刻更新本表 + G3，并把新学到的结构写进 `.nova/memory.yaml`（lesson 标签）。

---

## 四、阶段一的第一次具体动作（✅ 已完成 2026-12-04）

S1 第一步：读 `run_loop.py`，只回答三个问题，写进 `docs/jarvis-notes/01-agent-loop.md`：

1. 一轮对话的生命周期里，它分了几个显式状态？名字分别是什么？
2. 哪些状态是 nova `agent_loop.py` 里没有的（尤其：工具失败后、上下文逼近上限时、需要用户确认时）？
3. 它的重试/回退是在状态机里表达，还是在函数里 if/else？（这条决定我该不该把 nova 的重试也提成状态）

这三问答完，S1 才算开了头。

**产出**：`docs/jarvis-notes/01-agent-loop.md`（122 行）。三条答案：
1. 两层共 6 个显式状态：`AgentStatus`(RUNNING/WAITING_MULTI/WAITING_SINGLE) +
   `LoopAction`(SKIP_TURN/CONTINUE/COMPLETE)；`run()` 本身不是状态机，是
   「阶段流水线 + 动作裁决」。
2. nova 缺 6 样，最要命的三样：没有「我在等你」状态、没有 SKIP_TURN、
   压缩是收尾后补而非调模型前防。
3. 边界是：**语义归枚举，技术归 if**。nova 技术重试不欠（`_stream_with_retry` +
   `_healer`），欠的是语义层——裸 `continue/break` 散在 5 处，读不出收尾原因。

**S1 给出的 kernel 候选改动（S2 起按优先级动手）**：
A 引入 `LoopAction` 三值收敛裸 break > C 压缩前置（接 G2）> B 补 `WAITING_INPUT`
状态 > D 工具调用失败自动修。

---

### S2 交付（2026-12-04）

- **会话状态分层已进 kernel**：`core/session_state.py`，三层 `Scope.TURN/TASK/DURABLE`，
  近层覆盖远层；`promote()`、`end_task(promote={...})` 显式升降层；`begin_turn/end_turn`
  强制清空单轮态且 **snapshot 永不落盘 TURN**；`prune()` + per-scope 条数上限两条淘汰线。
- **接进持久化**：`core/session.py` 的 `SessionManager.state`，`save()` 并入
  `metadata["session_state"]`，`resume()` 恢复。冒烟实测 TASK/DURABLE 往返成功、TURN 回来是 None。
- **测试**：`kernel/tests/test_session_state.py` 18/18 通过（零依赖，`.venv/bin/python` 直跑）。
- **规则装配**：核对结论——nova 早已对齐（`agent_loop.py:1135` 调
  `select_rules_for_task(..., max_rules=3)`，无 provider 回退关键词），无需改动。
- **留尾**：`Scope.TASK` 尚无 `agent_loop.run()` 里的自动 begin/end，需手动开合；
  自动化留给后续，别当已完成。

## 五、下一阶段（S2）的第一次具体动作（已定，不要重新想）

读 `jarvis_agent/session_manager.py`（1472 行），只回答三个问题，写进
`docs/jarvis-notes/02-session-rules.md`：

1. 它怎么定义「一次会话的边界」——按进程、按任务、还是会话可移植（能存盘续）？
2. 临时态 / 任务态 / 长期态分了几层？各自的淘汰条件是什么？
3. `rules_manager` 在什么时机装配规则——每轮重装、按任务类型切，还是启动时装一次？

---

## 六、为什么值得跑这么久

我这边的问题从来不是"不会写代码"，是**遇到没见过的形状就现编**：三次白跑找 token、压缩拍阈值、记忆记脏。Jarvis 那套结构是有人踩过坑之后收敛出来的形状。把这些形状学进 kernel，比再多写两千行功能有用。

一年级要补的课，就是这个。
