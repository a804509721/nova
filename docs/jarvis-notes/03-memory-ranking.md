# S3 · 记忆检索升级：从「命中排序」到「多维度归一排序」

> 来源：`/home/ubuntu/refs/jarvis/src/jarvis/jarvis_memory_organizer/smart_retrieval.py`（663 行）
> 对照实现：`kernel/nova_kernel/core/memory_retrieval.py`
> 日期：2026-12-04 · 验收：`kernel/tests/test_memory_ranking.py`

---

## 一、它怎么做的

### 1. 四维打分，先各自归一成 0–100 再加权

```python
total = tag_match * 0.3 + content_similarity * 0.4 + time_freshness * 0.15 + usage_frequency * 0.15
```

四个维度各算各的分，量纲统一后加权求和：

| 维度 | 权重 | 它怎么算 |
|---|---|---|
| tag_match | 30% | 共享标签数 × 0.5 + 内容相似度 × 0.5（混合，不是纯标签） |
| content_similarity | 40% | 关键词集合的 **Jaccard 相似度**（交集/并集） |
| time_freshness | 15% | 7 天内 = 100 分，之后每 7 天掉 10 分，最低 10 分 |
| usage_frequency | 15% | `min(100, usage_count * 10)` —— 命中 10 次封顶 |

### 2. 两段式：先粗筛候选，再精排

`_retrieve_candidates` 先按类型/标签过滤出候选池，精排时还有一道门槛：

```python
score = tag_overlap * 0.5 + content_similarity * 0.5
if tag_overlap >= 2 or content_similarity >= 0.3:   # 低于门槛的直接丢
```

**不相关的条目不进候选池**，而不是进了池子靠其它维度"垫"上来。

### 3. 命中即回写使用统计

`_update_usage_stats()` 在检索命中后增加 usage_count 和 last_used —— 检索本身
就是训练信号：常用的记忆越容易被再次取到，形成正反馈。

### 4. query 预处理：意图分类 + 标签扩展

`_classify_query` 判类型（事实查询/操作指引/偏好回忆…），`_expand_tags` 把
query 词映射成候选标签，`_extract_keywords_from_context` 从会话上下文补词。
检索类型决定候选池范围（默认只查长期层）。

---

## 二、为什么这么设计

1. **量纲统一才有可比性**。旧实现把「相关度 × 4.0 + 标签 + 优先级」直接相加、
   再乘时效系数——数字之间没有共同标尺，调参靠感觉。归一后每一项都是
   0–1，权重可以独立调整，出了问题能定位到具体维度。

2. **内容是主导，但不是唯一**。40% 给内容相似度，剩下 60% 分给标签/时效/频率：
   既让"沾边"的赢过"完全不沾边"，也让长期沉淀的高价值条目有机会靠近。
   纯按内容排会让每条新写的短句都挤掉硬约束。

3. **门槛比权重更关键**。权重只能调整相对次序，门槛才能决定"谁有资格参与
   竞争"。`content_similarity >= 0.3` 这一行是整套排序的骨架——没有它，
   priority 高的无关条目照样能靠其它维度拿高分。

4. **正反馈需要饱和**。`usage_count * 10` 封顶到 100，避免一条老条目因为
   历史上被取过 500 次就永久霸榜——饱和函数是防赢者通吃的必要设计。

---

## 三、我和它差在哪

### 差异清单

| 项 | Jarvis | Nova（改前） | 结论 |
|---|---|---|---|
| 打分结构 | 四维归一 + 加权 | 相关度×4 + 标签 + 优先级，再乘时效 | 量纲混乱，不可调 |
| 相关性度量 | Jaccard（交集/并集） | overlap / |query|（覆盖率） | 保留覆盖率：中文 2-gram 下 Jaccard 对短句惩罚过重 |
| 无关条目 | 候选池门槛挡掉 | 靠加权排序，**会霸榜** | 必须补门 |
| 使用频率 | 15% 权重参与排序 | 只在 `prune_plan` 里用，**不参与检索** | 补进排序 |
| 时效 | 15% 权重，7 天阶梯 | 乘法系数 0.6–1.0 | 改成独立维度 |
| 候选池 | 两段式（类型/标签粗筛） | 全量遍历 | **不照搬**：nova 记忆规模 20–60 条，全量打分零成本 |
| 硬约束保护 | 无（纯靠分数） | pinned 独立槽位 + 白名单 | **nova 更强，保留不该丢** |
| 标签含义 | 内容标签（主题） | 元标签（lesson/constraint/preference） | 语义不同，权重降到 0.08 |

### 落地的改动（`memory_retrieval.py`）

新增 `rank_score()`：五维归一加权

```
total = 0.55*相关性 + 0.08*标签命中 + 0.15*时效 + 0.10*使用率 + 0.12*优先级
```

- **相关性** = `|query ∩ entry| / |query|`（查询覆盖率，0–1）
- **标签命中** = `|query ∩ tags| / |query|`
- **时效** = `(_recency_weight - 0.6) / 0.4`，即把原有衰减函数映射到 0–1
- **使用率** = `hits / (hits + 2)`（饱和，命中 2 次到 0.5）
- **优先级** = `min(priority, 5) / 5`

外加一道**相关性门**：`relevance == 0` 的普通条目直接返回 0 分。
pinned 不受影响，它本来就走独立槽位（`select()` 先填 pinned 再填其余）。

`select()` 的排序键从 `score()` 换成 `rank_score()`；`score()` 保留不删，
供旧调用方和对比基准使用。

### 实测（20 条真实提问 + 24 条仿真记忆，gold 人工标注）

| 指标 | 旧排序 | 新排序 |
|---|---|---|
| hit@5 | 0.522 | **0.783** |
| precision@5 | 0.522 | **0.783** |

提升主要来自那道门：改前前 5 名长期被「checkpoint 教训」「目标台账」
「session_store 绕过」这些高 priority + 新日期的条目占满，不管问什么。

7 条仍未命中的都是**词面零交集**的情况，例如：
- 「怎么知道它起来了」→ gold 是「background 进程要用 process 工具轮询」
- 「检索为什么只认关键词」→ gold 是「memory_retrieval 用中文 2-gram 切词」
- 「别一段话拆成三段说」→ gold 是「套话式三段回复用户会烦」

这属于语义检索的范畴（`sklearn` 未装，语义索引 disabled），靠调权重解决不了，
**别在这里继续调参**。真正的下一步是装 embedding 后端——那是另一个阶段的活。

### 测试

`kernel/tests/test_memory_ranking.py`：
- `test_rank_score_is_normalized`：所有条目分数落在 0–1
- `test_zero_relevance_entry_scores_zero`：无关的高 priority 条目必须是 0 分（防霸榜回归）
- `test_pinned_still_unconditional`：无关键提问也保留硬约束（保险不能丢）
- `test_usage_lifts_hit_entry`：同等相关度下 hits 高的排前
- `test_new_beats_or_matches_old`：20 条真实提问上不许退步

回归：`test_memory_ranking` / `test_memory_retrieval`(14/14) /
`test_memory_lifecycle` / `test_prompt_tiers` / `test_identity` /
`test_session_state`(22/22) 全绿。
