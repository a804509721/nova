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
| S1 | 主循环测绘 | `jarvis_agent/run_loop.py`(908) `jarvis_agent/__init__.py`(2629) | 画出状态机图，标注 nova `agent_loop.py` 缺哪几个状态 | 笔记含状态机图 + 差异清单 ≥5 条 | 未开始 |
| S2 | 会话与规则装配 | `session_manager.py`(1472) `rules_manager.py`(1193) | 会话状态分层（临时/任务/长期），规则按任务类型装配 | 单元测试覆盖分层迁移 | 未开始 |
| S3 | 记忆检索升级 | `memory_organizer.py`(726) `smart_retrieval.py`(663) | 检索从 2-gram 命中改成排序（时效+命中率+层级），补 G1 的"取" | 检索质量对 20 条真实提问的命中率对比表 | 未开始 |
| S4 | 改前算影响面 | `code_analyzer/impact_analyzer.py`(859) `context_manager.py`(650) | 改文件前自动算引用面 + 相关测试，输出给模型 | 对 kernel 自身跑一次，报出真实影响文件 | 未开始 |
| S5 | 符号级查询 | `jarvis_lsp/daemon.py`(1432) `server_manager.py`(554) | 接 pyright LSP：定义/引用查询，替代 grep 猜 | 同一问题 grep 与 LSP 结果对比，LSP 更准的用例 ≥3 | 未开始 |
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

## 四、阶段一的第一次具体动作（已定，不要重新想）

S1 第一步：读 `run_loop.py`，只回答三个问题，写进 `docs/jarvis-notes/01-agent-loop.md`：

1. 一轮对话的生命周期里，它分了几个显式状态？名字分别是什么？
2. 哪些状态是 nova `agent_loop.py` 里没有的（尤其：工具失败后、上下文逼近上限时、需要用户确认时）？
3. 它的重试/回退是在状态机里表达，还是在函数里 if/else？（这条决定我该不该把 nova 的重试也提成状态）

这三问答完，S1 才算开了头。

---

## 五、为什么值得跑这么久

我这边的问题从来不是"不会写代码"，是**遇到没见过的形状就现编**：三次白跑找 token、压缩拍阈值、记忆记脏。Jarvis 那套结构是有人踩过坑之后收敛出来的形状。把这些形状学进 kernel，比再多写两千行功能有用。

一年级要补的课，就是这个。
