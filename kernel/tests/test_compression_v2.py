"""压缩侧四项进化的回归测试（7 条清单第 3-6 项）。

对应 docs/compare-vs-hermes-openclaw-jarvis.md 第 6 节：
  3. 尾部按 token 保护      → TailTokenProtectionTest
  4. 摘要预算比例上限       → SummaryBudgetTest
  5. 媒体驱逐（不进摘要）   → MediaEvictionTest
  6. 压缩可观测性（落盘）   → CompressionStatsLogTest
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nova_kernel.core.context_compressor import (  # noqa: E402
    SUMMARY_MAX_FRACTION,
    TAIL_TOKEN_CAP,
    TAIL_TOKEN_FLOOR,
    TAIL_WINDOW_FRACTION,
    CompressionStats,
    ContextCompressor,
)
from nova_kernel.core.interfaces import Message, Role, ToolCall  # noqa: E402


def _msg(role: Role, text: str = "", tool_calls=None, tool_call_id="") -> Message:
    calls = [ToolCall(id=i, name="terminal", arguments={}) for i in (tool_calls or [])]
    kw = dict(role=role, content=text, tool_calls=calls)
    if tool_call_id:
        kw["tool_call_id"] = tool_call_id
        kw["name"] = "terminal"
    return Message(**kw)


class TailTokenProtectionTest(unittest.TestCase):
    """尾部保护要看 token，不能只看条数。"""

    def test_少量超长消息也能被保下来(self):
        # 3 条各 ~4000 token 的工具输出 + 一堆短消息。
        # 按条数保护（protect_last_n=6）只会留下前一条尾巴那种短消息，
        # 把真正需要的工具结果推进摘要区 —— 这是要修的病。
        big = "x" * 12000  # 约 3000+ token
        msgs = [_msg(Role.USER, "开始") for _ in range(20)]
        msgs += [_msg(Role.TOOL, big, tool_call_id="c1") for _ in range(3)]
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        comp.protect_last_n = 2

        start = comp._tail_start(msgs)
        kept = comp.estimate_messages_tokens(msgs[start:])
        self.assertGreaterEqual(kept, comp.estimate_tokens(big), "至少保住最后一条超长结果")
        self.assertLess(start, len(msgs), "必须真的切掉一段，不能整段锁住")
        self.assertLessEqual(
            kept, comp.tail_token_target * 1.5 + 64, "不能无限往回吃，要受 token 上限约束"
        )

    def test_小窗口不会把整个上下文锁进尾部(self):
        # 8k 窗口下 10k 保底比窗口还大，若直接取 max() 会压不动。
        comp = ContextCompressor(provider=MagicMock(), context_length=8000)
        self.assertLessEqual(comp.tail_token_target, int(8000 * TAIL_WINDOW_FRACTION))
        self.assertLess(comp.tail_token_target, TAIL_TOKEN_FLOOR)

    def test_大窗口受硬帽约束(self):
        comp = ContextCompressor(provider=MagicMock(), context_length=1_000_000)
        self.assertLessEqual(comp.tail_token_target, TAIL_TOKEN_CAP)

    def test_短对话不得被整段锁住(self):
        # 总量远小于 10k 时不压也合理，但要保证调用方拿到的是可压缩的切点
        msgs = [_msg(Role.USER, "hi") for _ in range(8)]
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        comp.protect_first_n = 1
        comp.protect_last_n = 2
        start = comp._tail_start(msgs)
        self.assertLessEqual(start, len(msgs) - comp.protect_last_n)

    def test_切点不落在工具结果上(self):
        msgs = [_msg(Role.USER, "u0"), _msg(Role.ASSISTANT, "a1"),
                _msg(Role.TOOL, "t1", tool_call_id="c1"),
                _msg(Role.USER, "u2"), _msg(Role.ASSISTANT, "a3"),
                _msg(Role.ASSISTANT, "", tool_calls=["c2"]),
                _msg(Role.TOOL, "t2", tool_call_id="c2")]
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        comp.protect_first_n = 1
        comp.protect_last_n = 1
        start = comp._tail_start(msgs)
        self.assertNotEqual(msgs[start].role, Role.TOOL, "切点落在 tool 上会丢掉它的发起方")


class SummaryBudgetTest(unittest.TestCase):
    """摘要预算必须有比例上限，不能在小窗口上把上下文撑爆。"""

    def test_小窗口摘要预算不超过窗口两成(self):
        comp = ContextCompressor(provider=MagicMock(), context_length=8192)
        ratio = int(8192 * SUMMARY_MAX_FRACTION)
        self.assertLessEqual(comp.summary_token_cap, max(512, ratio))
        self.assertLess(comp.summary_token_cap, comp.max_summary_tokens,
                        "小窗口上 4096 的默认值本身就该被压下来")

    def test_大窗口保留原始上限(self):
        comp = ContextCompressor(provider=MagicMock(), context_length=200_000)
        self.assertEqual(comp.summary_token_cap, comp.max_summary_tokens)

    def test_摘要预算下限保护(self):
        comp = ContextCompressor(provider=MagicMock(), context_length=1000)
        self.assertGreaterEqual(comp.summary_token_cap, 512, "再小摘要就没信息量了")


class MediaEvictionTest(unittest.TestCase):
    """媒体/base64 绝不进摘要。"""

    def test_base64图片被摘掉(self):
        blob = "data:image/png;base64," + "A" * 5000
        msgs = [_msg(Role.USER, f"看这张图 {blob}"),
                _msg(Role.ASSISTANT, "我看到了")]
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        out = comp._serialize_for_summary(msgs)
        self.assertNotIn("A" * 200, out, "base64 长串不许出现在摘要输入里")
        self.assertIn("已从摘要中移除", out)
        self.assertIn("我看到了", out, "普通文本必须保留")

    def test_媒体标记被摘掉(self):
        msgs = [_msg(Role.TOOL, "[MEDIA: screenshot] 画面里是一个登录框", tool_call_id="c1")]
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        out = comp._serialize_for_summary(msgs)
        self.assertIn("已从摘要中移除", out)

    def test_普通长文本不被误伤(self):
        msgs = [_msg(Role.USER, "代码" * 500)]
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        out = comp._serialize_for_summary(msgs)
        self.assertNotIn("已从摘要中移除", out, "不能把普通长文本当媒体")

    def test_估算不把base64当正文(self):
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        msgs = [_msg(Role.USER, "data:image/png;base64," + "A" * 100000)]
        out = comp._serialize_for_summary(msgs)
        self.assertLess(len(out), 1200, "摘要输入必须被真正压缩掉")


class CompressionStatsLogTest(unittest.TestCase):
    """压缩记账必须落盘，否则事后无法回答「什么时候压的、压了多少」。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._old = os.environ.get("NOVA_DATA_DIR")
        os.environ["NOVA_DATA_DIR"] = self.tmp

    def tearDown(self):
        if self._old is None:
            os.environ.pop("NOVA_DATA_DIR", None)
        else:
            os.environ["NOVA_DATA_DIR"] = self._old

    def test_每次压缩追加一行JSON(self):
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        stats = CompressionStats(
            messages_before=40, messages_after=12,
            tokens_before=50000, tokens_after=18000,
            strategy="摘要压缩", elapsed_seconds=1.234,
        )
        stats.summary_tokens = 1200
        stats.trigger_tokens = 70400
        comp._record_stats(stats)
        comp._record_stats(stats)

        path = Path(self.tmp) / "compression_stats.jsonl"
        self.assertTrue(path.exists(), "必须生成 JSONL")
        lines = path.read_text(encoding="utf-8").strip().splitlines()
        self.assertEqual(len(lines), 2, "每次压缩一条，追加不覆盖")
        rec = json.loads(lines[0])
        for key in ("ts", "strategy", "tokens_before", "tokens_after",
                    "reduction_pct", "summary_tokens", "trigger_tokens", "elapsed_s"):
            self.assertIn(key, rec, f"缺字段 {key}")
        self.assertEqual(rec["summary_tokens"], 1200)

    def test_记账失败不影响压缩(self):
        # 目录不可写也不能抛
        bad = Path(self.tmp) / "afile"
        bad.write_text("x")
        os.environ["NOVA_DATA_DIR"] = str(bad)  # 指向文件而非目录
        comp = ContextCompressor(provider=MagicMock(), context_length=128000)
        comp._record_stats(CompressionStats(messages_before=1, messages_after=1))  # 不抛即通过


if __name__ == "__main__":
    unittest.main(verbosity=2)
