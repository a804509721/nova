# Nova 目标台账（Goal Ledger）

> 用途：长期目标的**唯一权威记录**。每轮对话我都要能看到，防止「聊完就忘」。
> 相关索引：[`.nova/memory.yaml`] 里存一条指向本文件的记忆；本文件存细节。
> 建档：2026-11-22 · 维护人：Nova · 验收人：陛下
> 最近收口：2026-11-23（G1 全里程碑落地 + 脏记忆治理）

---

## G1 · 越用越聪明：持久记忆闭环

**立项**：2026-11-22
**状态**：🟢 已落地（2026-11-23），进入「观察运行质量」阶段
**一句话**：从「只存不学」变成「写 → 炼 → 取」的闭环。

### 现状实证（2026-11-22 立案时）
| 项 | 实测 |
|---|---|
| `.nova/USER.md` | 290 字节，仅 2 条（称呼、改完即重启并报成本） |
| `.nova/memory.yaml` | 本日之前 **0 条**；手动写入 1 条后重开实例可读回 → 持久化本身没问题 |
| 语义检索 | `sklearn` 未安装，已 disabled，只剩关键词匹配 |
| 自动沉淀 | 98 次调用的一轮对话中，可沉淀教训 3 条，自动写入 **0 条** |

### 三处断链（立案时）
1. **写**：全靠人提醒或我偶然想起，没有自动抽取。
2. **炼**：事实平铺堆叠，不归纳成规律（"只认实证"这类画像从未生成）。
3. **取**：`get_context()` 全量注入 prompt，不按本轮问题检索，只能靠 8KB 上限硬扛，满了丢最旧。

### 里程碑
| 阶段 | 内容 | 状态 |
|---|---|---|
| M1-B | ~~压缩黑名单~~ | ❌ 复核为伪需求（压缩碰不到 system prompt 里的记忆块） |
| M1-C | 注入改 top-k：按本轮 query 检索 3-5 条（BM25/jieba 零依赖） | ✅ 2026-11-22 |
| M2-A | 每轮结束自动抽 1-3 条候选事实落盘（带来源 convId，可撤销） | ✅ 2026-11-23 |
| M3-D | 分层淘汰：硬约束永久 / 事实流 90 天 / 按命中率打分 | ✅ 2026-11-23 |
| M4 | 撤销路径（稳定 id + remove_entry + forget 工具） | ✅ 2026-11-22 |

### M1-C 交付记录（2026-11-22）

- 新增 `kernel/nova_kernel/core/memory_retrieval.py`：纯函数检索层，中文 2-gram +
  英文/数字词元，零外部依赖；`xxx.py` 同时注册基名，避免带不带扩展名匹配不上。
- `prompt_builder.py:364` 已接线：有 query 走检索，无 query 保持全量（向后兼容）。
- **pinned 白名单**（lesson/constraint/goal/profile…）无条件保留 —— 这是防「筛掉
  checkpoint 教训再崩一次」的那道保险。
- 回归测试 9/9 通过。

**M1-B 复核结论（伪需求）**：原计划「压缩时保护记忆块」的前提是错的 ——
记忆块由 `prompt_builder._build_memory_block()` 拼进 **system prompt**，而
`context_compressor.compress()` 只处理 `messages` 数组，压缩根本碰不到记忆。
这条划掉，别再照原计划做一遍。

### M4 撤销路径（2026-11-22 完成）

- `MemoryEntry.id`：8 位稳定 id，由文本 sha1 派生 —— 老记忆文件没有 id 字段也能
  重放出同一个，否则每次启动 id 都变，撤销就废了。
- `MemoryLayer.remove_by_id()` / `MemoryManager.remove_entry()`：支持唯一前缀，
  过短拒绝、歧义返回 None，绝不瞎猜。
- `identity.remove_fact()` / `tools/forget_tool.py`（工具名 `forget`）：**USER.md 终于能撤了**。
  它此前只追加、每轮注入，记错一条会持续污染之后所有对话。
- 测试：`kernel/tests/test_memory_retrieval.py` **14/14 通过**；老 identity 测试 8/8 OK。

### M2-A 交付记录（2026-11-23）
- `MemoryManager.auto_extract(user_message, conv_id)`：规则式抽取，**不调 LLM**
  （省成本 + 避免记脏双保险）。命中 `_AUTO_PATTERNS` → 落 short-term 层，
  带 `origin=convId` 溯源，同文本去重。
- 接线点：`agent_loop.py:1037`，每轮 `run` 收尾调用一次，失败只记 warning 不影响主流程。
- `_is_durable()` 做质量门：长期信号词优先，一次性时间词拒绝，其余保守收。
- 晋升：`promote_short_term()` 只搬 `PROMOTE_TAGS`（preference/constraint/avoid/
  identity/environment/lesson），打 `auto-promoted` 标记，便于日后批量清理。

### M3-D 交付记录（2026-11-23）

- `MemoryEntry` 带 `hits` / `last_used`，`mark_hits()` 在检索时回写命中。
- `memory_retrieval.prune_plan()` 综合打分：priority + 命中次数 − 45 天半衰期老化，
  `FACT_TTL_DAYS = 90` 事实流过期即淘汰。
- `MemoryLayer.evict()` 在 `add()` 时触发，**pinned 标签永不淘汰**。
- `MemoryManager.prune(ttl_days)` 提供手动/定时入口。

### 脏记忆治理（2026-11-23，实测踩坑）

现象：`memory.yaml` 中被 `auto-promoted` 自动晋升了两条纯噪声 ——
`的也是这样吗`、`用 path 一次画完整个心`。它们每轮注入，白烧 token 还干扰判断。

根因：抽取正则只认关键词、不认句子完整性；`_is_durable()` 默认收（保守），
于是半句话一路过两道门，成了「长期规律」。

修法（`memory_manager.py`）：
- 新增 `_looks_like_fragment()`：虚词开头 / 语气词结尾的短句 / 4 字以内无实义符号 → 判碎片。
- 两道门都加这层：`_is_durable()`（进 short-term 时）与 `promote_short_term()`（升长期时）。
- 已按 M4 撤销路径删掉那两条（`remove_entry` 前缀匹配），project 层剩 5 条。
- 自测 7 拒 / 5 留全对；4 个测试套件（retrieval / lifecycle / prompt_tiers / identity）全绿。

### 验收标准（怎么算做完了）
- 连续 3 轮对话，我能主动引用上一轮的偏好或踩过的坑，且**不需要您提醒**。
- 记忆条目稳定增长，单轮注入始终 ≤ 预算，不因条目变多而变慢或变贵。
- 记错时有明确撤销路径（按 id 删除 + 来源可追溯）。

### 目标文件
`kernel/nova_kernel/core/memory.py`、`core/prompt_builder.py`、`core/context_compressor.py`、`tools/memory_tool.py`

---

## G2 · 压缩抗抖动（Jarvis/Skill 对比 7 条清单第 1-6 项）

**状态**：🟢 已改（2026-11-23），待长会话实测复核
**依据**：`docs/compare-vs-hermes-openclaw-jarvis.md` 第 6 节
**实测（立案时）**：`grep -ci thrash context_compressor.py` = 0；阈值固定 0.80 不分档
**现状**：
- 阈值按窗口比例取 **55%**（`agent_loop.py`，比原来的 80% 早压、留足余量，间接消除「压完立刻再压」）。
- 每次 `run` **只压一轮**（`agent_loop.py:1153` 注释：压完还超说明窗口根本不够用，不再连压）。
- 分档：不再需要按模型分档，55% 对小窗口同样成立且更保守。
**验收**：长会话中不再出现「压完立刻再压」。

### G2 第二轮（2026-12-04，读完 Jarvis 源码后的三处结构性修正）

上一轮是**调阈值**（80%→55% + 每轮只压一次）——那是治症状：`_maybe_compress`
用的还是 `SLIDING_WINDOW`，压一次不保证压够，压不够就留给下一轮再压一次。
读了 `/home/ubuntu/refs/jarvis`（275 文件 / 11.5 万行）之后改的是结构：

| # | 改法 | 落点 | 解决什么 |
|---|---|---|---|
| 1 | 摘要生成**重试到成功**（默认 4 次，1/2/4/8s 退避，全部失败才进 600s 冷却） | `_generate_summary` | 以前一次空返回就 `return None`，历史留给滑窗硬丢，下一轮又逼近阈值 |
| 2 | 摘要末尾附**事实快照**（系统生成、不经过模型）：仓库/分支/未提交改动/`git diff --stat`，上限 1800 字 | `_build_ground_truth` / `_with_ground_truth` | 摘要会漏会记错；改过哪些文件这类硬事实不能靠模型转述 |
| 3 | **压完必须真的降下来**：`compress(target_tokens=trigger)`，当轮缩尾重压（≤2 轮，缩尾只在本轮生效、`finally` 还原）；目标线低于结构下限（尾部地板 800 + 摘要 tokens）时立刻收手不空转 | `compress` / `_shrink_tail` | 「压完立刻再压」的根因是没压够，不是阈值不对 |
| 4 | `_maybe_compress` 与 `compact_context` 改用 `SUMMARY` 策略；压完仍超才回落滑窗兜底 | `agent_loop.py` | 摘要保信息、滑窗只当安全网 |

**实测**：`/tmp/check_compress.py` 11/11 通过（重试次数、空摘要重试、
全失败返回 None 且进冷却、结果低于目标线、缩尾还原、不可达目标不空转、
尾部消息未切坏）；`python -m unittest discover kernel/tests` **352 通过 / 13 跳过 / 0 失败**。
**未验证**：真实长会话（>100 轮）下的抖动是否真消失——这项只能靠跑出来。

### 压缩侧四项进化（2026-11-23 第二批，清单第 3-6 项）

| # | 项 | 改法 | 落地位置 |
|---|---|---|---|
| 3 | 尾部按 token 保护 | `_tail_start()` 从「保 N 条」改「保 N token」，总量超窗口时按比例缩，硬帽 40k / 保底 10k，切点仍不会落在 TOOL 上 | `context_compressor.py` |
| 4 | 摘要预算比例上限 | `summary_token_cap` = max(512, min(max_summary_tokens, 窗口×20%))，小窗口上 4096 的默认值会被压下来 | 同上 |
| 5 | 媒体驱逐 | `_serialize_for_summary()` 摘掉 `data:` base64 与 `[MEDIA:…]` 标记，只留「已从摘要中移除」占位 | 同上 |
| 6 | 压缩可观测 | 每压一次追加一行到 `data/compression_stats.jsonl`（前后条数/token、压缩率、摘要 token、触发阈值、耗时），记账失败不抛 | `_record_stats()` |

**测试**：`kernel/tests/test_compression_v2.py` 14/14 通过；全套 37 个测试文件回归全绿。

**为什么第 3 项非改不可**：原策略「保护最后 6 条」在**少量超长工具输出**的
场景下完全失效 —— 6 条短消息加起来才几百 token，而真正的 30k 工具结果被推进
摘要区碾成一句话，之后模型就再也看不到原文。按 token 保护才和真实成本对齐。

---

## G3 · 轨迹与成本可见性（2026-11-23）

**状态**：🟢 已修，待重启后首轮实测确认

两个静默 bug，都是「接口在、数据空」型，看代码看不出来，只有实跑才暴露：

1. **`trace.usage` 恒为 null**
   - 现象：`data/traces/**/*.json` 里 `usage` 字段永远是 null，replay 页成本栏空白。
   - 根因：`agent-service.js` 用 `e.data.runId === runId` 精确匹配 usage 事件，但
     usage 事件里是**内核自己的 UUID**，外壳的 `runId` 是 `rmwt...` 短 id —— 两套 id
     体系，永远匹配不上，`pop()` 拿到空对象。
   - 修法：改按「本会话 + 本轮时间窗」**累计**该窗口内所有 usage 事件
     （一轮多次 LLM 调用要加总，取最后一条是错的），产出 `cost/costCny/tokens/calls`。
2. **`GET /api/traces` 恒返回 `{"traces":[]}`**
   - 根因：`listTraces` 用 `tracePath(dataDir, null, 'x')` 反推目录，convId 为空时
     落到 `traces/unknown/`，而真实轨迹按会话分目录存。
   - 修法：convId 为空时遍历 `traces/*/` 全部子目录，并顺带带出 `usage`/`verdict`/`convId`。
   - 实测：修后总计 **158** 条、本会话 **39** 条；`tests/trace-store.test.js` 6/6 通过。

**教训**：这类 bug 不会报错、不会崩，只是**静默地什么都不显示**。凡是「已接线但页面空白」，
先怀疑 id 体系不匹配和「空参数落到默认目录」两件事。

---

## 附：教训区（我踩过的坑，永不进摘要）

| 日期 | 教训 | 后果 |
|---|---|---|
| 2026-11-22 | 改内核文件前必须先 checkpoint | 改 `acp_server.py` 把工作台弄崩，靠外部 agent 救回 |
| 2026-11-22 | 搜代码别只搜一个路径 | 搜 `apps/shell/public` 找不到画布，实际在 `apps/shell/web`，误判「前端没做」 |
| 2026-11-23 | 自动抽取必须有碎渣门 | 两条半句话被晋升成长期规律，每轮注入白烧 token |
| 2026-11-23 | 台账不更新等于没做 | M2-A/M3-D 早已落地，台账还写「未开工」，差点重做一遍 |

---

## G3 · 沙箱：三档策略 + 诚实降级（7 条清单第 7 项）

**立项**：2026-11-23（陛下追问「你现在没有沙箱机制是吧」）
**状态**：🟡 策略层已落地，**隔离后端缺失**（本机实测结论见下）
**一句话**：把「有没有沙箱」从口头承认变成可查询、可拒绝、可审计的机制。

### 本机实测能力（2026-11-23，容器内）
| 后端 | 结果 |
|---|---|
| bwrap / firejail / nsjail | 全部未安装 |
| `unshare -Ur` | ✗ `write /proc/self/uid_map: EPERM` |
| landlock | securityfs 未挂载，无 ABI 可查 |
| 内核 | 6.8.0-124-generic |
| **可用** | POSIX rlimit、环境变量收敛、工作目录约束 |

结论：**这台机器做不了内核级隔离**，只做得出策略层。此前 `docs/ROADMAP-codex-parity.md`
把沙箱列为「零中断前提」，正是因为它决定了「能不能不问就执行」——没有后端时，
每次都还得靠审批，这个前提没有改变。

### 已落地（kernel/nova_kernel/core/sandbox.py + shell_tool.py 接线）
| 能力 | 行为 |
|---|---|
| 三档语义 | `read-only` / `workspace-write`（默认）/ `full-access`，env `NOVA_SANDBOX_MODE`，也接受调用级 `sandbox_mode` |
| 后端探测 | `detect_backend()` 只认能真跑的后端；`enforced=False` 一路带到工具 metadata |
| bwrap 包装 | read-only：`--ro-bind / /` + `--unshare-net`；workspace-write：额外 `--bind <ws> <ws>` |
| 诚实降级 | 无后端时 `sandbox_note` 说明原因，绝不声称已隔离 |
| 严格模式 | `NOVA_SANDBOX_STRICT=1` + read-only + 无后端 → **拒绝执行**，不裸跑 |
| 背景进程 | 后端存在时拒绝（尚未接入 spawn），无后端时照旧 |
| 环境收敛 | 子进程一律拿不到 `NOVA_TOKEN`；read-only 档清第三方 key |
| 资源限额 | `NOVA_SANDBOX_MEM_MB/FSIZE_MB` 显式开启（preexec_fn 有线程死锁风险，不默认开） |

**测试**：`kernel/tests/test_sandbox.py` 21/21；全套 38 个测试文件回归全绿。

### 未做（别当成已完成）
- 真隔离：需要 bwrap 或 Landlock 绑定，本机装不了。
- 网络出口控制：只有 bwrap 的 `--unshare-net` 一条路。
- 背景进程的包装：现在选择拒绝而非放行。
- **改动尚未生效**：内核进程仍跑旧代码，下次重启工作台后才生效（陛下要求本轮不重启）。

---

## G4 · 聪明感改造：把 harness 的每一分智力用满（2026-11-30）

**立项**：2026-11-30（外部评审驱动：与 Trae/AutoClaw 类产品的差距分析 → 改造计划 HTML → 本轮落地）
**状态**：🟡 第一批四项已落地（本地 dev，未推送），待实测复核
**一句话**：差距不在架构在积累——建立四条流水线，把教训、规划、诊断、评测变成闭环。

### 诊断结论（详见改造计划 HTML §01）
| # | 诊断 | 仓库证据（2026-11-30 实测） |
|---|---|---|
| D1 | 智能上限 = 接入的模型 | models.json 支持任意端点，本地小模型无任何标注 |
| D2 | 提示词纪律积累薄 | BUGLOG 仅 3 条 |
| D3 | update_plan 可用但无强制力 | plan / anchor / gate 三零件缺一根联动线 |
| D4 | 校验停在语法级 | post_edit 只有 py_compile / node --check |
| D5 | 评测闭环太薄 | evals/tasks 仅 10 题 |

### 本轮落地（A/B/C/D/E 第一批）
| 项 | 内容 | 落点 | 验收方式 |
|---|---|---|---|
| A | 默认模型分层 | models.example.json：执行器条目归 Agent 组、旗舰建议写进 desc、新增 GLM 云端示例 | 新装用户首次看到选型引导；无代码改动，JSON 合法性自查 |
| B | 教训反哺流水线 | docs/LESSON-PIPELINE.md（三件套铁律）+ prompt_builder stable 段新增 Lesson discipline 块（首批 3 条） | 三件套台账成文；stable 段变化属预期内缓存失效 |
| C | 事中规划纪律 | agent_loop：≥6 次工具调用未建 plan → 内部提醒一次；收尾对账 plan 遗留步骤 → 通知通道亮事实 | 内核测试回归全绿；t07 类任务 plan 全程可见待实测 |
| D | 诊断回灌 | post_edit：ruff（Python）/ tsc --noEmit（TS，需 tsconfig + 本地 typescript），缺工具静默降级，NOVA_LANG_DIAG=0 关闭 | kernel/tests/test_post_edit_diag.py |
| E | 评测扩容起步 | 新增 t11-search-discipline（搜代码别只搜一个路径） | npm run eval:selfcheck 全绿 |
| B-003 | evals 管道探测一次广播（本轮实测发现并修复） | evals/run.js + BUGLOG 台账 + stable 段纪律 | self-check 单题 23s → 亚 5s |

### 明确未做（别当成已完成）
- H 发布卫生：git filter-repo 清历史 + 泄漏 key 吊销需人工执行，本轮未动。
- C 外壳侧：completion-gate 增加 plan 维度需要协议登记（verdict shape 变更，须先改 protocol/README.md + events.json），本轮只做内核侧。
- F 上下文经济：code_symbols 工具未建；检索先行纪律已并入 B 的 stable 段。
- E 题量目标未到：30 题（一个月）/ 50 题（一季度），当前 20 题（2026-12-07 从 11 题扩到 20 题，t12~t20 为跨 3 文件长任务）。
- 全部改动仅在本地 dev 分支，未推送远端。
- B-003 根因 2（ETIMEDOUT 只杀 cmd 外壳、node 孙进程成孤儿）未修，正确方案是 Job Object / 进程组级终止。

---

## G5 · 真 Jarvis 化：常驻 × 理解 × 主动 × 手 × 嘴（2026-12-01）

**立项**：2026-12-01（G4 收尾后的存在层升级；详见 [docs/PLAN-jarvis.md](PLAN-jarvis.md)）
**状态**：🟡 M1 常驻化本轮落地（服务器 corepu-nova），其余未开工
**一句话**：Jarvis 的无敌感 = 五个 80% 相乘（常驻×理解×主动×手×嘴）；骨架齐全，缺的是焊接。

### 里程碑
| 阶段 | 内容 | 状态 |
|---|---|---|
| M1 | 常驻化：systemd（Restart=always）+ 每分钟看门狗 hang 自愈 | 🟢 本轮落地（deploy/nova.service + nova-watchdog.sh，已装 corepu-nova；SIGKILL 后 13s 自愈实测） |
| M1.5 | 崩溃上报：启动标记轮换 boot-prev.json + at 比对判定强杀，启动时推通知中心 | 🟢 本轮落地（SIGKILL 实弹验收：通知中心收到 killed-or-power-loss 上报） |
| M2 | 主动监控：POST /api/notifications 推送端点 + nova-monitor.sh 每 5 分钟巡检（服务/端口/磁盘/内存/晨报） | 🟢 本轮落地（POST 链路实测 ok:true，监控 cron 已装 */5；微信晨报需在微信会话内配 cron，待陛下启用） |
| M3 | 理解：画像注入已上线（core/profile.py 零 LLM 聚合 → prompt context 档；服务器真实记忆实测 6 条画像）；项目全景/节律层未做 | 🟡 核心已上线 |
| M4 | 嘴：实测微信语音输入已自带转写（voice_item.text）；输出侧微信 API 只渲染文字（实测记录），网页 TTS 已有——语音回复 + 皮套口型并入 assistant 项目 | 🟡 本方案范围内收口 |
| M5 | 手·加强：内置浏览器 BrowserTool（Playwright 无头 Chromium）——open/snapshot（[n] 引用号）/click/fill/scroll/screenshot/console；懒启动 + 闲置 180s 自关（3.6G 内存纪律）；JS 页面/登录态操作可用，CodeBuddy 式页面闭环 | 🟢 本轮落地（corepu-nova 装 playwright+chromium，E2E 实测） |
| M5.1 | 浏览器面板：聊天列抽屉（终端同款）实时显示 AI 正在操作的云端浏览器画面——内核每次动作自动落 panel.jpg + state.json，shell 两端点，前端 1.5s 轮询（打开才轮询）。这是「不做扩展、复刻 KiKi/CodeBuddy 可视体验」的落地方案 | 🟢 本轮落地（线上实拍：面板显示真实画面，f7aacba + 6c0b523） |

### M1 验收标准（行为级）
- SIGKILL 后 60s 内端口 53988 自行恢复、首页 200（systemd Restart=always，RestartSec=5）
- 看门狗连续 2 次探活失败自动 systemctl restart nova 并落 data/watchdog.log
- 部署实况（2026-12-01）：服务器实测通过，kill 验收后 systemd 新 PID 接管，0.0.0.0:53988

### 明确不做
- 不做智能家居/物联网全家桶；不做独立 App；语音 ASR 放本机不放服务器（3.6G 内存跑不动 whisper）。

---

## G3 · 长跑：把 Jarvis 的骨架学进 kernel

**立项**：2026-12-04 · **状态**：🟡 进行中（S1–S4 ✅ 完成，下一阶段 S5）
**一句话**：不是读书，是把 `/home/ubuntu/refs/jarvis`（11.5 万行 / 28 模块）的结构拆开，长到
`kernel/nova_kernel`（2.6 万行）身上；每阶段必须落进 kernel 一处可验证的改动才算完成。
**计划全文**：`docs/learning-plan-jarvis.md`（阶段表 + 纪律 + 每轮接续方式）
**笔记目录**：`docs/jarvis-notes/`

### 为什么要跑这么久
现有短板不是功能，是**没见过收敛过的形状**：三次白跑找 token、压缩拍阈值、记忆记脏，
都是遇到没见过的形状现编。阶段表按「结构」而非「功能」排，就是为了补这个。

### 八个阶段（详见计划文件）
S1 主循环测绘 → S2 会话与规则装配 → S3 记忆检索排序 → S4 改前算影响面 →
S5 LSP 符号查询 → S6 命令风险分级 → S7 规则索引可检索 → S8 多入口统一会话。

### 纪律
1. 不抄代码，每处落地自己重写；2. 不搬功能，必须有可跑测试/demo；
3. 一阶段验收前不开下一阶段；4. 笔记 ≤300 行，只写「怎么做的/为什么/差在哪」。

### 断点（每轮醒来先看这里）
- 当前阶段：**S6 命令风险分级**（S1 ✅ S2 ✅ S3 ✅ S4 ✅ S5 ✅，2026-12-04）
- S5 已验收（2026-12-04 第二轮）：LSP 客户端内联进 `core/code_agent/symbols.py`
  （stdio JSON-RPC + 按项目根复用 + 请求串行 + 超时自杀 + atexit；`didOpen` 后取
  definition/references/`publishDiagnostics`）。CLI 加 `--diagnostics <file>`、
  `--no-lsp` 强制 AST（用于对照验收）。
  - **同名不同绑定已能分开**：`close` 在仓库里有 6 份定义，AST 报 19 处引用（含
    `os.close`/`f.close`/`client.close` 全混一起），LSP 对 `experience_engine.close`
    报 **0**（确实无人调用）；同一名字查 `_LspSession.close` 报 **7 处**，精确分家。
  - 对照用例 4 个一致（`_render` 1/1、`remove_entry` 2/2、`auto_extract` 4/4）——
    精度不是靠漏报换的。
  - 诊断实测抓出 2 条真错误（类型不匹配 + 未定义名）；等安静期取最新版本，不一到即返。
  - 降级：`NOVA_LSP_DISABLE=1` 或无 pyright 时静默回 AST，`backend`/`note` 字段
    永远写明走的是哪条路。
  - 测试 `tests/test_symbol_query.py` 6/6（无 LSP 时 3 skip 仍绿）。
  - 缺口（笔记 05 已列全）：无 daemon、`query()` 只导向 `defs[0]`、无 `didChange`
    文本同步、pyright 需另装。
- S6 起手线索：`jarvis_sec/workflow.py`(749) 的命令分级 + `verification.py`(1075) 的
  验证链；验收标准是「20 条真实命令分级表，误判 ≤2」。先读 kernel 现有
  `tools/shell_tool.py` 的 `_is_dangerous` 名单式判断，把它换成分级。
- S4 已收口（2026-12-04）：`code_analyzer/dependency_graph.py` 加 `get_transitive_dependents`
  （反向 BFS，max_depth=8 兼作环刹），`core/code_agent/impact_analyzer.py` 重写依赖链段
  （传递闭包 + 入口识别 `_is_entry_file` + 波及入口升 HIGH + tests 单列出 affected_files +
  IMPORT 名剔除）、新增 `code_agent/impact.py` CLI；`core/post_edit.py` 打通行范围 1..∞
  与 `entry_files` 字段。test_impact_analyzer 9/9、test_post_edit_diag 15/15。
  笔记 `docs/jarvis-notes/04-impact-analysis.md`。
- S2 尾巴已收口（2026-12-04）：TASK 层跟 `update_plan` 自动开合 ——
  `session_state.sync_plan_to_task_state()`（纯函数，可单测）由
  `agent_loop._sync_plan_to_task_state()` 在 update_plan 钩子里调用：
  首份清单 `begin_task`、每份清单刷新 `plan`/`current_step` 断点、全 completed 即
  `end_task` 清空。TURN 层则挂在 `acp_server` 每次请求边界（`begin_turn`/`end_turn`），
  且落盘统一走 `SessionManager.save_for()`（原先 `_session_store.save` 绕过 manager，
  snapshot 根本没进 metadata —— 这个坑本轮一并修掉）。
- 测试：`tests/test_session_state.py` 22/22 过；端到端冒烟（save_for→resume）实证
  TASK/DURABLE 往返、TURN 永不出库。其余五套件（retrieval/prompt_tiers/identity×2/lifecycle）全绿。
- **接线复查（重要教训）**：上一轮的 `save()`/`resume()` 接线在真实链路上**根本没被调用** ——
  `acp_server` 两处保存、两处恢复都直接走 `_session_store`，绕过 `SessionManager`。
  已全部改走 `manager.save_for()` / `state.restore()`；迭代检查点保存也带上 `session_state`。
  结论写进笔记：**能力接进 manager 不等于接进链路，必须 grep 所有 `_session_store.` 调用点**。
- 已完成：S1 → `docs/jarvis-notes/01-agent-loop.md`；S2 → `docs/jarvis-notes/02-session-rules.md`
  （jarvis 是「主快照 + 4 辅助文件」按文件名分区、留 10 份数量裁剪、无 TTL；
  分层能力已进 nova kernel：`core/session_state.py` + `core/session.py` 接线，18/18 测试过）
  （jarvis 用 `AgentStatus` 3 态 + `LoopAction` 3 值分层：语义归枚举、技术归 if；
  nova 缺「我在等你」状态、缺 SKIP_TURN、压缩是撞了才补）
- kernel 待做（S1 结论，按优先级）：A 收敛裸 break 成 `LoopAction` >
  C 压缩前置（接 G2）> B 补 `WAITING_INPUT` > D 工具调用自动修
- S3 ✅ 完成（2026-12-04）→ `docs/jarvis-notes/03-memory-ranking.md`
  - jarvis 骨架：四维归一（tag .3 / content .4 / freshness .15 / usage .15，100 分制）
    + 候选池门槛（`similarity>=0.3 or tag_overlap>=2`）+ 命中回写 usage_count。
  - nova 落地 `memory_retrieval.rank_score()`：五维归一到 0–1 加权
    （相关性 .55 / 标签 .08 / 时效 .15 / 使用率 .10 / 优先级 .12），
    外加**相关性门**（`relevance==0` 的普通条目直接 0 分）。pinned 独立槽位保留。
  - 实测（20 条真实提问 × 24 条仿真记忆，gold 人工标注）：hit@5 **0.522 → 0.783**，
    prec@5 0.522 → 0.783。提升主要来自相关性门——改前前 5 名长期被高 priority +
    新日期的条目霸榜，与问什么无关。
  - 刻意不照搬：候选两段式粗筛（nova 记忆 20–60 条，全量打分零成本）。
  - 已知边界：7 条未命中全是词面零交集（"怎么知道它起来了"→process 轮询那条），
    属语义检索范畴（sklearn 未装，语义索 disabled），**调权重解决不了，别再调**。
  - 测试 `tests/test_memory_ranking.py` 5 条 + 其余六套件全绿（retrieval 14/14、
    session_state 22/22、lifecycle/prompt_tiers/identity×2 OK）。
- S4 起点：读 jarvis `code_analyzer/impact_analyzer.py`(859) + `context_manager.py`(650)，
  取它「改前算引用面 + 相关测试」的结构；落地目标是对 kernel 自身跑一次，
  报出改某文件时的真实影响文件集（nova 现状：靠人工 grep，无自动影响面）。

### 自动推进（2026-12-04 落实）

长跑不再等陛下驱动：

- **执行器**：shell 内置 longrun 模式已启动，会话 `c91fced16ff4`，模型 `nova-kernel`，
  `maxRounds=20` / `maxMinutes=480`。每轮按 goal 里写死的五步走：读断点 → 做该阶段
  具体动作 → 更新台账与计划表 → commit → `task_report`。进度以 assistant 消息落进本会话。
- **目标文本**：`data/longrun-goal.txt`（改目标就改这个文件，脚本每次重启时读它）。
- **看门狗**：`scripts/longrun-watch.sh`，crontab `*/20` 跑一次。逻辑：G3 收口即退出 →
  有 running 不动 → 当日重启 ≥3 次则停手（防跑飞烧钱）→ 否则重启长跑。
  日志 `data/longrun-watch.log`。
- **停机不死**：longrun 状态在 `data/` 落盘，服务重启后看门狗 20 分钟内会拉起来。
- **人工叫停**：`curl -X POST $NOVA_SHELL_URL/api/longrun/stop -H "x-nova-token: $NOVA_TOKEN"`
  （或 `crontab -l | grep longrun-watch` 删掉那行），之后它不会自己回来。
