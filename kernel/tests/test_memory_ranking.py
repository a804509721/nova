"""S3 记忆检索排序验收：20 条真实提问上的旧排序 vs 新加权排序。

为什么要有这个文件：改排序算法最容易「感觉更聪明了」，实际上把原来能命中的
条目挤掉。这里用一份仿真实记忆集 + 20 条来自真实工作场景的提问 + 人工标注的
gold 答案，跑出 hit@5 / precision@5 对照表，新排序输给旧排序就不许合入。
"""

from __future__ import annotations

import sys
import time

sys.path.insert(0, ".")

from nova_kernel.core import memory_retrieval as mr
from nova_kernel.core.memory_manager import MemoryEntry

NOW = time.time()
DAY = 86400.0

# ── 仿真实记忆集：语义与当前工作台里真实条目一致，下标即 gold 标注用的 id ──
MEM = [
    MemoryEntry(text="改内核文件（acp_server.py 等）前先 checkpoint，上次把工作台改崩了", tags=["lesson"], priority=5, created_at=NOW - 3 * DAY),
    MemoryEntry(text="长期目标台账在 docs/goals.md，改动前先读它", tags=["goal"], priority=4, created_at=NOW - 5 * DAY),
    MemoryEntry(text="搜代码要跨目录：前端在 apps/shell/web，不在 public", tags=["lesson"], priority=4, created_at=NOW - 40 * DAY),
    MemoryEntry(text="渲染 SVG 要输出即绘制，别等整张图画完再补动画", tags=["lesson"], priority=3, created_at=NOW - 60 * DAY),
    MemoryEntry(text="流式渲染复杂 SVG 时不要每次刷新重建整图，收尾阶段才建", tags=["lesson"], priority=3, created_at=NOW - 60 * DAY),
    MemoryEntry(text="用户不喜欢请示式回复和仪式性客套", tags=["preference"], priority=3, created_at=NOW - 90 * DAY),
    MemoryEntry(text="不要在回复里报金额、花费、token 数", tags=["avoid"], priority=4, created_at=NOW - 90 * DAY),
    MemoryEntry(text="记忆写入要保守：宁可少记，不要记脏", tags=["lesson"], priority=3, created_at=NOW - 20 * DAY),
    MemoryEntry(text="压缩阈值按窗口 55%，每次 run 只压一轮", tags=["lesson"], priority=3, created_at=NOW - 15 * DAY),
    MemoryEntry(text="沙箱三档策略，bwrap 不可用时要诚实降级而不是假装隔离", tags=["lesson"], priority=3, created_at=NOW - 25 * DAY),
    MemoryEntry(text="模型配置在 apps/shell/models.json，改完热重载，不用重启", tags=["environment"], priority=2, created_at=NOW - 10 * DAY),
    MemoryEntry(text="background 进程要用 process 工具轮询，不要前台长阻塞", tags=["lesson"], priority=2, created_at=NOW - 30 * DAY),
    MemoryEntry(text="npm run build 之后要重启 workbench 才生效", tags=["environment"], priority=2, created_at=NOW - 35 * DAY),
    MemoryEntry(text="菜单不要有悬浮效果", tags=["avoid"], priority=4, created_at=NOW - 45 * DAY),
    MemoryEntry(text="git push 前先跑测试，推远端要问", tags=["preference"], priority=3, created_at=NOW - 50 * DAY),
    MemoryEntry(text="acp_server 里 _session_store 直连会绕过 SessionManager", tags=["lesson"], priority=3, created_at=NOW - 2 * DAY),
    MemoryEntry(text="memory_retrieval 用中文 2-gram 切词，零依赖", tags=["environment"], priority=1, created_at=NOW - 70 * DAY),
    MemoryEntry(text="cron 长跑用 crontab 加 longrun-watch 那行，停用就删掉那行", tags=["environment"], priority=2, created_at=NOW - 8 * DAY),
    MemoryEntry(text="套话式三段回复用户会烦", tags=["preference"], priority=2, created_at=NOW - 100 * DAY),
    MemoryEntry(text="patch_file 模糊匹配会误替换，改大文件前先备份", tags=["lesson"], hits=4, priority=2, created_at=NOW - 55 * DAY),
    MemoryEntry(text="Canvas 只放会被反复打开的东西，一次性回答不进画布", tags=["rule"], priority=2, created_at=NOW - 12 * DAY),
    MemoryEntry(text="delegate_task 适合大范围搜索，主上下文只收结论", tags=["environment"], priority=1, created_at=NOW - 18 * DAY),
    MemoryEntry(text="终端命令输出太长会被折叠，需要时用 read_file 看落盘文件", tags=["environment"], priority=1, created_at=NOW - 22 * DAY),
    MemoryEntry(text="pip install 后要确认 venv 里装的，不是系统 python", tags=["lesson"], priority=2, created_at=NOW - 65 * DAY),
]

# ── 20 条真实提问 + gold（应被注入的条目下标）──
CASES: list[tuple[str, set[int]]] = [
    ("我要改 acp_server.py 的请求处理", {0, 15}),
    ("现在长期目标是什么，台账在哪", {1}),
    ("前端那个菜单组件在哪找", {2}),
    ("心形 SVG 画出来的动画有点假", {3, 4}),
    ("你这个回复太客套了，烦", {5, 18}),
    ("把这次的花费报一下", {6}),
    ("记忆里怎么老有奇怪的半句话", {7}),
    ("长会话感觉越来越慢，是不是压缩抖动", {8}),
    ("沙箱在没装 bwrap 的机器上怎么办", {9}),
    ("想把默认模型换成 claude", {10}),
    ("跑了个 mkdocs 服务，怎么知道它起来了", {11}),
    ("改了前端代码要重启吗", {12}),
    ("侧边栏那种浮起来的阴影效果不想要", {13}),
    ("能不能直接推到远端", {14}),
    ("session resume 之后任务进度丢了", {15, 0}),
    ("检索为什么只认关键词", {16}),
    ("让它每天自己跑一轮", {17}),
    ("别一段话拆成三段说", {18}),
    ("这个文件替换了好几个地方，不是你想要的", {19}),
    ("这个方案要不要放进右边的面板", {20}),
    ("搜代码库太慢了，能不能并行", {21}),
    ("命令输出太长看不到全部", {22}),
    ("装了个包但 import 还是找不到", {23}),
]


def rank(use_new: bool) -> list[tuple[float, float]]:
    """返回每条 case 的 (hit@5, precision@5)。"""
    out = []
    for query, gold in CASES:
        q_tokens = mr.tokenize(query)
        fn = mr.rank_score if use_new else mr.score
        ordered = sorted(
            MEM,
            key=lambda e: (-fn(e, q_tokens, NOW), -(e.created_at or 0.0)),
        )
        top5 = ordered[:5]
        idx = {id(e): i for i, e in enumerate(MEM)}
        got = {idx[id(e)] for e in top5}
        hits = len(got & gold)
        out.append((1.0 if hits else 0.0, hits / max(1, len(gold))))
    return out


def summarize(rows: list[tuple[float, float]]) -> tuple[float, float]:
    return (
        sum(r[0] for r in rows) / len(rows),
        sum(r[1] for r in rows) / len(rows),
    )


def test_rank_score_is_normalized():
    q = mr.tokenize("改内核前先 checkpoint")
    for e in MEM:
        s = mr.rank_score(e, q, NOW)
        assert 0.0 <= s <= 1.0, f"{s} out of range for {e.text[:20]}"


def test_pinned_still_unconditional():
    """硬约束不许因为跟提问无关被挤掉 —— 排序换了，保险不能丢。"""
    kept, omitted = mr.select(MEM, "今天天气怎么样", top_k=8)
    texts = " ".join(e.text for e in kept)
    assert "checkpoint" in texts, "lesson 条目被无关键提问挤掉了"
    assert omitted > 0


def test_new_beats_or_matches_old():
    old_hit, old_prec = summarize(rank(use_new=False))
    new_hit, new_prec = summarize(rank(use_new=True))
    print(f"\n  hit@5   旧 {old_hit:.3f} → 新 {new_hit:.3f}")
    print(f"  prec@5  旧 {old_prec:.3f} → 新 {new_prec:.3f}")
    assert new_hit >= old_hit - 1e-9, "新排序 hit@5 退步了"
    assert new_prec >= old_prec - 1e-9, "新排序 precision@5 退步了"


def test_zero_relevance_entry_scores_zero():
    """无关条目必须是 0 分，否则 priority+时效 会让它霸榜（实测踩到过）。"""
    q = {"svg", "动画"}
    unrelated = MemoryEntry(text="pip install 后要确认 venv", tags=["lesson"], priority=5, created_at=NOW)
    assert mr.rank_score(unrelated, q, NOW) == 0.0
    related = MemoryEntry(text="渲染 svg 要输出即绘制", tags=["lesson"], priority=1, created_at=NOW - 200 * DAY)
    assert mr.rank_score(related, q, NOW) > 0.0


def test_usage_lifts_hit_entry():
    """hits 参与排序：同等相关度下，被反复命中的条目要排前面。"""
    q = {"patch", "file"}
    hot = MemoryEntry(text="patch file 替换误伤", tags=[], hits=8, created_at=NOW - 60 * DAY)
    cold = MemoryEntry(text="patch file 替换误伤", tags=[], hits=0, created_at=NOW - 60 * DAY)
    assert mr.rank_score(hot, q, NOW) > mr.rank_score(cold, q, NOW)


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"  ✓ {name}")
    print("全部通过")
