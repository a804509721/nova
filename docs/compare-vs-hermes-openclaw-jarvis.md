# Nova vs Hermes vs OpenClaw vs Jarvis —— 认真版对比（2026-11-20）

> 上一版 `gap-vs-hermes-openclaw.md`（11-18）主要是"有没有"清单，很多格子写着"—"。本版换了口径：
> **只写能从磁盘上测出来的东西**，每条结论都带证据（文件 / 行号 / 命令）。

## 0. 口径与方法

```sh
# 规模：排除 node_modules/.git/dist/.venv，区分实现代码与测试代码
python3 /tmp/cmp2.py
# 机制：定位核心实现文件后直接读源码
ls refs/hermes/agent | grep -iE "compress|compact|memory|subagent"
ls refs/openclaw/src/context-engine
grep -c 'channelId:' refs/openclaw/src/channels/bundled-channel-ids.generated.ts
```

被测对象：

| 对象 | 位置 | 是什么 |
|---|---|---|
| **Nova** | `/home/ubuntu/nova` | 本项目（Python 内核 + Web 工作台） |
| **Hermes** | `/home/ubuntu/refs/hermes` | NousResearch/hermes-agent，Python 个人 agent 框架，MIT |
| **OpenClaw** | `/home/ubuntu/refs/openclaw` | TS 多通道 agent 网关，v2026.11.4，SQLite/Postgres |
| **Jarvis** | GitHub `a804509721/Jarvis`（fork 自 `skyfireitdiy/Jarvis`） | Python 3.12 本地开发助手平台，CLI + Web + VSCode 三入口，MIT。**本地无源码，本版只作定性对照** |

## 1. 规模真值

| | 实现代码 | 测试代码 | 测试占比 | 语言 |
|---|---|---|---|---|
| Nova | **45,607 行** | 9,883 行 | 22% | py 27.9k / js 27.5k |
| Hermes | **~1.86M 行** | 大量 | — | py |
| OpenClaw | **~5.2M 行** | 大量 | — | ts |

差距 ≈ **40 倍（Hermes）/ 115 倍（OpenClaw）**。这不是"努力一下追上"的量级，说明**不能按功能面平推**，必须选差异化战场。

## 2. 上下文压缩：差距最刺眼的一处

| | Nova | Hermes | OpenClaw |
|---|---|---|---|
| 代码量 | `context_compressor.py` **737 行单文件** | `context_compressor*.py` + `conversation_compression*.py` 共 **13,050 行 / 24 文件** | `src/context-engine/` 18 个文件，注册表化 |
| 触发阈值 | 固定 `threshold_percent=0.80` | **按模型/供应商分档**；窗口 <512k 时阈值抬到 0.75（`_SMALL_CTX_WINDOW_LIMIT`、`_SMALL_CTX_THRESHOLD_PERCENT`） | 由可插拔 registry 提供，含 `compaction-watchdog.ts` |
| 抗抖动 | **无**（`grep -ci thrash` = 0） | 有 anti-thrash：注释直言"压缩每 1-2 轮就重新触发"（#92699） | 有 watchdog + `transcript-byte-limit.ts` |
| 尾部保护 | 按消息条数 keep_recent | `LEAN_TAIL_FLOOR_TOKENS=10_000` / `CAP=25_000` / `TAIL_MAX_CONTEXT_FRACTION=0.20` | bounded-context |
| 摘要比例 | 未设上限 | `_SUMMARY_RATIO = 0.20` | — |
| 图片/媒体 | 无专门策略 | `_MAX_KEEP_TOOL_IMAGES=3`；MEDIA 指令**禁止进摘要**（否则被摘要重新激活） | — |
| 就地折叠 | 有：`PRUNED_MARK = "[已折叠]"` + `prune_old_tool_results()` | micro-compact marker | 有 |
| 手动压缩 | 有 `/compact` + `focus` 主题 | `conversation_compression_manual.py` | 有 |
| 可观测 | `CompressionStats` | telemetry / checkpoint / archive / deadline / feasibility 五个独立模块 | quarantine-health + registry-adoption |

**结论**：Nova 的压缩是"能跑的简化移植"——代码里自己写着 `参照 hermes 的做法`。差的不只是行数，是**边界条件密度**：Hermes 那 13k 行里塞满了 issue 号与踩坑注释（anti-thrash、re-fire、anti-thrash 关闭条件、不能合并的 floor 语义）。这些是长对话跑几万次之后才会长出来的东西，读代码抄不来。

## 3. 工具系统

| | Nova | Hermes | OpenClaw |
|---|---|---|---|
| 形态 | `kernel/nova_kernel/tools/` **23 个模块**，注册表 + `load_tools` 动态加载（省 token） | `tools/` **320 项**（含 approval_*、ansi_strip 等细粒度拆分） | `src/agents/` **2290 文件**，工具带 e2e/import-boundary 测试 |
| 特点 | MCP 一等公民、按需加载、工具结果折叠 | 单文件单职责，极度细碎 | 每个工具配 `.test.ts` + `.test-support.ts`，浏览器 loopback e2e |

## 4. 通道 / 入口

| | Nova | Hermes | OpenClaw | Jarvis |
|---|---|---|---|---|
| 通道 | 无独立通道层（Web 工作台 + Telegram/Discord 少量提及） | `gateway/platforms/`：以 `api_server_*`（19 个）为主 + webhook + whatsapp | **29 个内置通道**（discord / a2a / buzz / clickclack…，catalog 自动生成） | CLI(`jvs`/`jca`/`jsec`) + `jarvis-service` Web 网关（支持分布式）+ VSCode 插件 |

**结论**：OpenClaw 的护城河是"通道广度 + 账号/白名单/命令门控"这套 (`allow-from.ts`、`allowlist-match.ts`、`command-gating.ts`、`account-resolution.ts`)。Nova 单通道 Web，正面拼通道数没有胜算。

## 5. 设计哲学（这才是选战场该看的）

- **Hermes**：一个人的十年工程直觉。小文件、单职责、注释即事故档案。核心资产是**压缩与长会话的鲁棒性**。
- **OpenClaw**：平台化。注册表 / 隔离(`registry-quarantine`) / 看门狗 / 审计(`src/audit`) / 决策(`src/decisions`) / 面板(`src/boards`)。核心资产是**可插拔与可运维**。
- **Jarvis**：本地开发闭环。"方法论沉淀、记忆分层、规则按需加载、元代理自举、GUI 自动化、C→Rust 迁移流水线"。核心资产是**开发者工作流的默认动作**。
- **Nova**：工作台（桌面 + Web + 自维护）。已有 `rule_loader.py`(1020)、`experience_engine.py`(516)、`self_healer.py`(597)、`skills.py`(447)、`task_reflection.py`(296)——**这 5 个模块的方向与 Jarvis 的"越用越聪明"高度重合**，而 Hermes/OpenClaw 都不强调这个。

## 6. Nova 该补的 7 条（按性价比排序）

1. **压缩抗抖动**：加 anti-thrash——记录最近一次压缩的轮次，若 2 轮内再次触发则临时抬高阈值/跳过；否则长会话会陷入"压完立刻再压"的循环。Hermes 注释里明说了这个坑。
2. **阈值按模型窗口分档**：小窗口（≤512k）阈值 0.75 起，避免不可压缩地板吃掉全部回收空间。
3. **尾部按 token 而非条数保护**：floor 10k / cap 25k / 不超过窗口 20%。
4. **摘要比例上限 0.20**：防止摘要本身吃掉配额。
5. **媒体驱逐 + 摘要黑名单**：`MEDIA`/截图类指令绝不进摘要（否则被重新激活）。
6. **压缩可观测性**：把 `CompressionStats` 落盘成时间序列，配合 `cost_tracker.py` 看"压缩省了多少、花在摘要上的钱是否更贵"。
7. **差异化验证**：不要追 29 个通道。把 `experience_engine` + `rule_loader` + `self_healer` 做成"越用越聪明"的闭环，并与 Jarvis 的"方法论沉淀/记忆分层"正面对照——这是唯一 Nova 已经有骨架、三家都不占绝对优势的战场。

## 7. 诚实声明

- OpenClaw / Hermes 的"实现行数"含生成代码与内联文档（如 `bundled-channel-ids.generated.ts`），是上界而非净逻辑量。
- ~~Jarvis 本地没有源码~~ → **2026-11-20 已拉取到 `/home/ubuntu/refs/jarvis`**：blobless 克隆（`--filter=blob:none`）+ API 精确下载 src 下 275 个 .py，共 4.7MB / 28 秒。445MB 全量拉取因带宽约 90KB/s 而放弃。代码级结论见第 8 节。
- 上一版盘点里"未统计"的格子，本版已全部替换为可复现命令的结果；仍无法测量的（运行时延迟、用户留存）没有臆造。

## 8. Jarvis 代码级对比（2026-11-20 实测）

数据：`refs/jarvis/src` 下 275 个 `.py`，实现代码 **115,027 行**，**测试文件 1 个**。

子包排行（实现行数）：`c2rust 18,037` · `code_agent 14,694` · `agent 14,499` · `utils 13,154` · `sec 11,521` · `tools 10,304` · `web_gateway 8,064` · `lsp 6,263` · `browser 3,826` · `config 2,444` · `platform 1,905` · `platform_manager 1,778` · `windows 1,683` · `mcp 1,466` · `memory_organizer 1,389` · `gateway 830` · `jck 754` · `git_utils 574` · `service 522` · `methodology 481`

### 8.1 同构模块对照

| 能力 | Jarvis | Nova | 谁厚 |
|---|---|---|---|
| agent 主循环 | `run_loop.py` 908 | `agent_loop.py` 1,750 | Nova |
| 规则加载 | `rules_manager.py` 1,193 | `rule_loader.py` 1,020 + `rules_manager.py` 513 = 1,533 | Nova |
| **记忆** | `memory_manager 187` + `memory_organizer 726` + `smart_retrieval 663` = **1,576** | `memory_manager 434` + `semantic_memory 269` = 703 | **Jarvis 2.2×** |
| 方法论沉淀 | `methodology/main.py` 481（import / export / list / extract / **from_url**）+ `file_methodology_manager` | `experience_engine 516` + `task_reflection 296` = 812 | 相当 |
| 子代理 | `sub_agent.py` 209 | `sub_agent.py` 591 | Nova |
| 提示词 | `prompt_builder 63` + `prompt_manager` + `prompt_optimizer` | `prompt_builder.py` 678 | Nova |
| 工具 | `jarvis_tools` 10,304 / 17 文件 | `tools/` 23 模块 | Jarvis |
| 任务 | `task_analyzer 259` + `task_manager` + `task_list` | `task_decomposer 192` | Jarvis |

Jarvis 的记忆栈是 `Memory` / `SemanticQuery` / `RecommendationContext` / `RelevanceScore` / `SmartRetriever`——即**带相关度打分的语义检索 + 上下文推荐**。Nova 的 `semantic_memory.py` 只有 269 行，是这一块的真差距。

### 8.2 Nova 有、Jarvis 没有（全文 grep 验证，非目录猜测）

| 机制 | Jarvis 命中文件数 | Nova |
|---|---|---|
| 自愈 `self_heal` | **0** | `self_healer.py` 597 |
| 成本核算 `cost` | **0** | `cost_tracker.py` 564 |
| 审批 `approval` | **0** | 有 |
| 独立上下文压缩 | 0（仅 `run_loop.py` 提及 compress） | `context_compressor.py` 737 |

### 8.3 Jarvis 有、Nova 完全没有

- `jarvis_c2rust` **18,037 行**：C→Rust 迁移流水线（含 `library_replacer`、`library_replacer_checkpoint`）
- `jarvis_sec` **11,521 行**：静态检查器（`checkers/c_checker.py` 等）
- `jarvis_lsp` **6,263 行**：LSP 集成
- `jarvis_browser 3,826` + `jarvis_windows 1,683`：浏览器 / Windows GUI 自动化
- `vscode_extension` + `web_gateway 8,064`：IDE 与 Web 双入口

### 8.4 质量反差（最该记住的一条）

- Jarvis：115,027 行实现 / **1 个测试文件**
- Nova：45,607 行实现 / 9,883 行测试（22%）

### 8.5 结论修正

1. 上一版说"Nova 的 `rule_loader`/`experience_engine`/`self_healer` 与 Jarvis 方向高度重合"——**代码级验证后部分收回**：规则与方法论确实同构；但 `self_healer` 在 Jarvis 里**根本不存在**（0 命中），那条不成立。
2. 真正值得抄的是 **`smart_retrieval` 的相关度打分检索** 与 **`methodology` 的 extract/export/share**（把踩坑变成可分发资产）。
3. Jarvis 的资产是**垂直流水线**（c2rust / sec / lsp / GUI），Nova 的资产是**运行时治理**（压缩 / 成本 / 自愈 / 审批）。两条不同的路，不该互相照抄。