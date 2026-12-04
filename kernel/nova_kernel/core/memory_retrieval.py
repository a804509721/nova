"""按相关性挑选记忆条目（G1-M1-C）。

### 为什么要挑
`get_context()` 以前是**全量**注入：条目一多就顶爆 prompt 预算，更糟的是
跟本轮问题无关的条目会稀释注意力——问「爬视频违法吗」，系统却塞进去十条
「改内核前先 checkpoint」以外的技术细节。

### 但挑会挑出事故
如果纯按相关度取 top-k，那么一条跟当前问题不相关的**硬约束**（"改内核前
必须 checkpoint"）就会被挤掉，然后我照着挤掉后的记忆去改内核，再崩一次。
所以这里分两类：

- **pinned**：tags 命中 ``PINNED_TAGS``（教训/硬约束/规则/画像/目标/坑）→
  **无条件保留**，不管跟本轮问题有没有关系。
- **其余**：按 (查询相关度 + 标签命中 + priority + 时间衰减) 打分取 top-k。

### 为什么是纯函数
只要求 entry 有 ``text / tags / priority / created_at`` 属性（duck typing），
不 import MemoryManager —— 既避免循环导入，又能直接对 dict 风格对象单测。
"""

from __future__ import annotations

import math
import re
import time
from typing import Any, Iterable, Sequence

# 这些标签意味着「丢了会出事」，检索时永不被挤掉
PINNED_TAGS: frozenset[str] = frozenset(
    {
        "constraint",   # 硬约束（陛下交代的规矩）
        "lesson",       # 踩过的坑
        "pitfall",      # 同上（reflection 用的名字）
        "rule",         # 规则
        "avoid",        # 明确不要做的事
        "profile",      # 用户画像
        "goal",         # 长期目标
        "identity",     # 身份信息
    }
)

# 这些标签的短期条目值得晋升为长期记忆（见 MemoryManager.promote_short_term）
PROMOTE_TAGS: frozenset[str] = frozenset(
    {"preference", "constraint", "avoid", "identity", "environment", "lesson"}
)

_STOP: frozenset[str] = frozenset(
    "的 了 是 在 我 你 他 它 和 就 都 也 这 那 个 吗 呢 吧 啊 请 帮 要 有 没 不 "
    "the a an is are was were to of and or for in on at it this that with you i".split()
)

_WORD_RE = re.compile(r"[a-zA-Z_][a-zA-Z0-9_.#+\-]*|\d+(?:\.\d+)?")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]+")

DEFAULT_TOP_K = 8
DEFAULT_MAX_CHARS = 2600


def tokenize(text: str) -> set[str]:
    """切词：英文/数字按词，中文按 2-gram（零依赖，够用且对短句友好）。"""
    toks: set[str] = set()
    if not text:
        return toks
    low = text.lower()
    for word in _WORD_RE.findall(low):
        if len(word) > 1 and word not in _STOP:
            toks.add(word)
            # `context_compressor.py` 同时注册基名：否则「带扩展名」和「不带扩展名」
            # 两种写法会成为两个互不相交的 token，检索时互相匹配不上。
            if "." in word:
                base = word.rsplit(".", 1)[0]
                if len(base) > 1:
                    toks.add(base)
    for run in _CJK_RE.findall(low):
        if len(run) == 1:
            if run not in _STOP:
                toks.add(run)
            continue
        for i in range(len(run) - 1):
            gram = run[i : i + 2]
            if gram not in _STOP:
                toks.add(gram)
    return toks


def is_pinned(entry: Any) -> bool:
    """硬约束/教训类条目：检索时无条件保留。"""
    return bool(PINNED_TAGS.intersection(getattr(entry, "tags", ()) or ()))


def _recency_weight(created_at: float, now: float, halflife_days: float = 45.0) -> float:
    """时间衰减：45 天半衰期。只在同等相关度时起区分作用，权重控制在 [0.6, 1.0]。"""
    if not created_at:
        return 0.8
    age_days = max(0.0, (now - created_at) / 86400.0)
    return 0.6 + 0.4 * (0.5 ** (age_days / halflife_days))


def score(entry: Any, query_tokens: set[str], now: float | None = None) -> float:
    """相关度打分。数量级设计：相关度是主导项，priority 只做微调。"""
    now = time.time() if now is None else now
    text = getattr(entry, "text", "") or ""
    tags = set(getattr(entry, "tags", ()) or ())
    priority = float(getattr(entry, "priority", 0) or 0)

    entry_tokens = tokenize(text) | set(tags)
    overlap = len(query_tokens & entry_tokens)
    relevance = 0.0
    if query_tokens:
        # 除以 sqrt(len(query)) 做长度归一，避免长问句天然占优
        relevance = 4.0 * overlap / math.sqrt(len(query_tokens))

    tag_bonus = 1.2 * len(query_tokens & tags)
    prio_bonus = 0.6 * priority
    base = relevance + tag_bonus + prio_bonus
    total = base * _recency_weight(getattr(entry, "created_at", 0.0) or 0.0, now)

    if is_pinned(entry):
        total += 3.0  # 兜底加成，保证排序上也靠前
    return total


# ── 排序打分（S3）：把「相关 / 标签 / 时效 / 命中率 / 重要性」归一到同一量纲 ──
#
# 旧的 score() 是把各项相加再乘时效系数 —— 量纲不统一，一条刚写的短句可以靠
# 4.0*overlap 压过一条 priority 很高的长期约束，而且 hits 完全没参与排序
# （只在 prune 里用了）。这里改成每一项各自压到 0..1 再加权求和，
# 分数可比、可解释，也便于日后调权重。

W_RELEVANCE = 0.55
W_TAG = 0.08
W_FRESH = 0.15
W_USAGE = 0.10
W_PRIORITY = 0.12

USAGE_SATURATION = 2.0   # hits / (hits + N)：命中 2 次就到 0.5，避免老条目赢者通吃
PRIORITY_SCALE = 5.0     # priority 常用 0..5


def _freshness(created_at: float, now: float) -> float:
    """时效归一到 0..1：_recency_weight 的输出区间是 [0.6, 1.0]。"""
    w = _recency_weight(created_at, now)
    return max(0.0, min(1.0, (w - 0.6) / 0.4))


def rank_score(entry: Any, query_tokens: set[str], now: float | None = None) -> float:
    """加权排序分（0..1）。各维度先归一，再按权重合成。

    pinned 不靠这个分数存活 —— select() 里它走独立槽位，这里只管普通条目。
    """
    now = time.time() if now is None else now
    text = getattr(entry, "text", "") or ""
    tags = set(getattr(entry, "tags", ()) or ())
    entry_tokens = tokenize(text) | tags

    if query_tokens:
        overlap = len(query_tokens & entry_tokens)
        relevance = overlap / len(query_tokens)          # 查询覆盖率
        tag_hit = len(query_tokens & tags) / len(query_tokens)
    else:
        relevance = tag_hit = 0.0

    hits = float(getattr(entry, "hits", 0) or 0)
    usage = hits / (hits + USAGE_SATURATION) if hits > 0 else 0.0
    prio = min(float(getattr(entry, "priority", 0) or 0), PRIORITY_SCALE) / PRIORITY_SCALE
    fresh = _freshness(float(getattr(entry, "created_at", 0.0) or 0.0), now)

    weighted = (
        W_RELEVANCE * relevance
        + W_TAG * tag_hit
        + W_FRESH * fresh
        + W_USAGE * usage
        + W_PRIORITY * prio
    )
    # 相关性门：完全没沾上本轮问题的普通条目直接归零。
    # 否则「priority 高 + 新」能让一条无关条目靠 0.2~0.3 分霸榜 —— 实测里
    # 前 5 名被 pinned、高 priority 的条目长期占满，真正相关的挤不进去。
    # pinned 不受影响：select() 里它走独立槽位。
    if query_tokens and relevance == 0.0:
        return 0.0
    return weighted


def select(
    entries: Sequence[Any],
    query: str,
    top_k: int = DEFAULT_TOP_K,
    max_chars: int = DEFAULT_MAX_CHARS,
    now: float | None = None,
) -> tuple[list[Any], int]:
    """挑出本轮要注入的条目，返回 ``(保留列表, 省略条数)``。

    规则：
    1. pinned 条目先全部占位（按 priority、再按新旧排序）。
    2. 其余按分数降序填到 ``top_k``（pinned 计入总额，不超过 2×top_k 硬上限）。
    3. 最后按累计字符数截断 —— 但 pinned 永不因超长被丢。
    """
    all_entries = [e for e in entries if getattr(e, "text", "")]
    if not all_entries:
        return [], 0

    q_tokens = tokenize(query)
    pinned = [e for e in all_entries if is_pinned(e)]
    pinned.sort(key=lambda e: (-float(getattr(e, "priority", 0) or 0), -(getattr(e, "created_at", 0.0) or 0.0)))
    others = [e for e in all_entries if not is_pinned(e)]
    others.sort(key=lambda e: (-rank_score(e, q_tokens, now), -(getattr(e, "created_at", 0.0) or 0.0)))

    hard_cap = max(top_k, 1) * 2
    kept: list[Any] = list(pinned[:hard_cap])
    for entry in others:
        if len(kept) >= hard_cap:
            break
        kept.append(entry)

    # 字符预算：pinned 全留，其余按顺序塞到装不下为止
    final: list[Any] = []
    used = 0
    for entry in kept:
        text = getattr(entry, "text", "") or ""
        cost = len(text) + 8
        if used + cost > max_chars and not is_pinned(entry):
            continue
        final.append(entry)
        used += cost

    omitted = len(all_entries) - len(final)
    return final, omitted


# 事实流的保鲜期：超过这个天数没被命中过、且从未被检索选中的条目，
# 显式 prune 时可以清掉（硬约束/pinned 标签永不适用）。
FACT_TTL_DAYS = 90.0


def _stale(entry: Any, ttl_days: float, now: float) -> bool:
    """是否已过期：看「最后一次被用到」而不是「创建时间」。

    用创建时间会误杀老而常青的条目（比如一年前的环境约定还天天命中）。
    """
    created = float(getattr(entry, "created_at", 0.0) or 0.0)
    last = float(getattr(entry, "last_used", 0.0) or 0.0) or created
    hits = int(getattr(entry, "hits", 0) or 0)
    if hits > 0:
        return False  # 被用过就不算过期，交给淘汰打分
    if last <= 0:
        return False  # 没有时间信息，不敢删
    return (now - last) / 86400.0 > ttl_days


def retention_score(entry: Any, now: float | None = None) -> float:
    """淘汰用的保留分（越高越该留）。pinned 返回 inf。

    与 `score()` 的区别：那是「和本轮问题多相关」，这是「长期有没有价值」。
    相关度靠 query 每次现算，保留分只看优先级、命中次数、新近程度。
    """
    if is_pinned(entry):
        return math.inf
    now = time.time() if now is None else now
    created = float(getattr(entry, "created_at", 0.0) or 0.0) or now
    last = float(getattr(entry, "last_used", 0.0) or 0.0) or created
    hits = int(getattr(entry, "hits", 0) or 0)
    prio = float(getattr(entry, "priority", 0) or 0)

    age_days = max(0.0, (now - created) / 86400.0)
    idle_days = max(0.0, (now - last) / 86400.0)
    recency = 1.0 / (1.0 + age_days / 45.0)   # 45 天半衰
    freshness = 1.0 / (1.0 + idle_days / 30.0)
    # 命中次数封顶到 10：否则一条早期高频条目会永久赖着不走
    return prio * 2.0 + min(hits, 10) * 1.5 + 6.0 * recency + 3.0 * freshness


def prune_plan(
    entries: Sequence[Any],
    max_entries: int | None = None,
    ttl_days: float = 0.0,
    now: float | None = None,
) -> tuple[list[Any], list[Any]]:
    """算出 ``(保留, 淘汰)``，不改动入参。调用方负责落盘。

    ``ttl_days`` 默认 0 = 不做时效清理，只有显式 prune 才传
    ``FACT_TTL_DAYS``；超限 evict 不按时间删，避免用户「记忆突然少了」。
    """
    now = time.time() if now is None else now
    keep: list[Any] = []
    dropped: list[Any] = []
    for entry in entries:
        if ttl_days > 0 and not is_pinned(entry) and _stale(entry, ttl_days, now):
            dropped.append(entry)
        else:
            keep.append(entry)

    if max_entries is not None and len(keep) > max_entries:
        ranked = sorted(
            keep,
            key=lambda e: (-retention_score(e, now), -(float(getattr(e, "created_at", 0.0) or 0.0))),
        )
        keep = ranked[:max_entries]
        dropped.extend(ranked[max_entries:])
    return keep, dropped


def mark_hits(entries: Iterable[Any], now: float | None = None) -> None:
    """记录「这次被注入过」。淘汰策略的输入，别在渲染路径上漏掉。"""
    now = time.time() if now is None else now
    for entry in entries:
        touch = getattr(entry, "touch", None)
        if callable(touch):
            try:
                touch(now)
            except Exception:  # 命中统计永远不该影响主流程
                pass


def render(entries: Iterable[Any], omitted: int = 0) -> str:
    """渲染成 markdown 列表；有省略时显式标出，免得我以为记忆就这么多。"""
    lines: list[str] = []
    for e in entries:
        tags = getattr(e, "tags", None) or []
        tag_str = f" [{', '.join(tags)}]" if tags else ""
        lines.append(f"- {getattr(e, 'text', '')}{tag_str}")
    if not lines:
        return ""
    if omitted > 0:
        lines.append(f"- _（按本轮问题筛掉 {omitted} 条；需要全部请说「记忆全量」）_")
    return "\n".join(lines)