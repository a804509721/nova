# Nova 目标台账（Goal Ledger）

> 用途：长期目标的**唯一权威记录**。每轮对话我都要能看到，防止「聊完就忘」。
> 相关索引：[`.nova/memory.yaml`] 里存一条指向本文件的记忆；本文件存细节。
> 建档：2026-11-22 · 维护人：Nova · 验收人：陛下

---

## G1 · 越用越聪明：持久记忆闭环

**立项**：2026-11-22
**状态**：🟡 已立项，未开工（等陛下排期）
**一句话**：从「只存不学」变成「写 → 炼 → 取」的闭环。

### 现状实证（2026-11-22 测量）
| 项 | 实测 |
|---|---|
| `.nova/USER.md` | 290 字节，仅 2 条（称呼、改完即重启并报成本） |
| `.nova/memory.yaml` | 本日之前 **0 条**；手动写入 1 条后重开实例可读回 → 持久化本身没问题 |
| 语义检索 | `sklearn` 未安装，已 disabled，只剩关键词匹配 |
| 自动沉淀 | 98 次调用的一轮对话中，可沉淀教训 3 条，自动写入 **0 条** |

### 三处断链
1. **写**：全靠人提醒或我偶然想起，没有自动抽取。
2. **炼**：事实平铺堆叠，不归纳成规律（"只认实证"这类画像从未生成）。
3. **取**：`get_context()` 全量注入 prompt，不按本轮问题检索，只能靠 8KB 上限硬扛，满了丢最旧。

### 里程碑
| 阶段 | 内容 | 代码量 | 风险 | 状态 |
|---|---|---|---|---|
| M1-B | ~~压缩黑名单~~ | ~15 行 | — | ❌ 复核为伪需求（见下） |
| M1-C | 注入改 top-k：按本轮 query 检索 3-5 条（BM25/jieba 零依赖） | ~60 行 | 低 | ✅ 2026-11-22 完成 |
| M2-A | 每轮结束自动抽 1-3 条候选事实落盘（带来源 convId，可撤销） | ~80 行 | 中（怕记脏） | 未开工 |
| M3-D | 分层淘汰：硬约束永久 / 事实流 90 天 / 按命中率打分 | ~40 行 | 低 | 未开工 |

### M1-C 交付记录（2026-11-22）

- 新增 `kernel/nova_kernel/core/memory_retrieval.py`：纯函数检索层，中文 2-gram +
  英文/数字词元，零外部依赖；`xxx.py` 同时注册基名，避免带不带扩展名匹配不上。
- `prompt_builder.py:364` 已接线：有 query 走检索，无 query 保持全量（向后兼容）。
- **pinned 白名单**（lesson/constraint/goal/profile…）无条件保留 —— 这是防「筛掉
  checkpoint 教训再崩一次」的那道保险。
- `memory_manager.promote_short_term()`：短期事实按 PROMOTE_TAGS 晋升长期，幂等。
- 回归测试 `kernel/tests/test_memory_retrieval.py`：零依赖可直接执行（本机装不上
  pytest），**9/9 通过**。

**M1-B 复核结论（伪需求，2026-11-22）**：原计划「压缩时保护记忆块」的前提是错的 ——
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

### 验收标准（怎么算做完了）
- 连续 3 轮对话，我能主动引用上一轮的偏好或踩过的坑，且**不需要您提醒**。
- 记忆条目稳定增长，单轮注入始终 ≤ 预算，不因条目变多而变慢或变贵。
- 记错时有明确撤销路径（按 id 删除 + 来源可追溯）。

### 目标文件
`kernel/nova_kernel/core/memory.py`、`core/prompt_builder.py`、`core/context_compressor.py`、`tools/memory_tool.py`

---

## G2 · 压缩抗抖动（Jarvis/Skill 对比 7 条清单第 1-2 项）

**状态**：⚪ 待排期（可能与 G1 同一轮做，因为都改 `context_compressor.py`）
**依据**：`docs/compare-vs-hermes-openclaw-jarvis.md` 第 6 节
**实测**：`grep -ci thrash context_compressor.py` = 0；阈值固定 0.80 不分档
**验收**：长会话中不再出现「压完立刻再压」；小窗口模型阈值自动降到 0.75。

---

## 附：教训区（我踩过的坑，永不进摘要）

| 日期 | 教训 | 后果 |
|---|---|---|
| 2026-11-22 | 改内核文件前必须先 checkpoint | 改 `acp_server.py` 把工作台弄崩，靠外部 agent 救回 |
| 2026-11-22 | 搜代码别只搜一个路径 | 搜 `apps/shell/public` 找不到画布，实际在 `apps/shell/web`，误判「前端没做」 |