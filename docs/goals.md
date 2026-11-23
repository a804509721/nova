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
