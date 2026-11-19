"""老工具输出折叠：不是等窗口满，而是每回合把用不到的丢掉。

现场数据（`node tools/run-breakdown.js 50b86d564adf 6`）：
同一会话里每回合等模型的中位数从 2.7s 涨到 5.5s，涨的全是再也用不到的工具输出
（grep 结果、整段文件、测试日志）——它们一直躺在上下文里，每回合重发重算。

压缩器本来就有，但触发条件是 NOVA_CONTEXT_WINDOW × 0.8：外壳按 models.json 下发
1000000 → 要 80 万 token 才压缩，实际上永远不会触发。所以改成"折叠跟窗口无关"。

参照 hermes/agent/context_compressor.py 的 _TOOL_RESULT_SUMMARIZERS 思路，
区别是这里不调模型（零成本、每回合可跑），只留工具名 + 开头若干字 + 原长度。
"""

import os
import unittest

from nova_kernel.core.interfaces import Message, Role
from nova_kernel.core.context_compressor import prune_old_tool_results, PRUNED_MARK


def _tool_msg(name, size):
    return Message(role=Role.TOOL, content=f"{name}-输出:" + "x" * size, name=name, tool_call_id=name)


class PruneOldToolResultsTest(unittest.TestCase):
    def test_keeps_recent_verbatim_and_folds_the_rest(self):
        msgs = [_tool_msg(f"t{i}", 2000) for i in range(5)]
        folded = prune_old_tool_results(msgs, keep_recent=2, keep_chars=400)

        self.assertEqual(folded, 3, "5 条里保留最近 2 条，折 3 条")
        for m in msgs[:3]:
            self.assertTrue(m.content.startswith(PRUNED_MARK), "老的必须是折叠态")
            self.assertIn("t", m.content, "折叠后仍要能看出是哪个工具")
            self.assertIn("原文 2,", m.content, "折叠后要标出原文长度")
            self.assertLess(len(m.content), 700, "折叠结果必须显著短于原文")
        for m in msgs[3:]:
            self.assertNotIn(PRUNED_MARK, m.content, "最近两条必须原文保留")

    def test_idempotent(self):
        msgs = [_tool_msg(f"t{i}", 2000) for i in range(5)]
        prune_old_tool_results(msgs, keep_recent=2)
        snapshot = [m.content for m in msgs]
        self.assertEqual(prune_old_tool_results(msgs, keep_recent=2), 0, "第二次不该再折")
        self.assertEqual([m.content for m in msgs], snapshot)

    def test_short_outputs_are_left_alone(self):
        # 短输出折了也没收益，反而丢信息
        msgs = [_tool_msg("ok", 20) for _ in range(5)]
        self.assertEqual(prune_old_tool_results(msgs, keep_recent=1, keep_chars=400), 0)

    def test_no_tool_messages_is_a_noop(self):
        msgs = [Message(role=Role.USER, content="你好"), Message(role=Role.ASSISTANT, content="在")]
        self.assertEqual(prune_old_tool_results(msgs), 0)

    def test_keep_recent_zero_folds_all(self):
        msgs = [_tool_msg("t", 2000)]
        self.assertEqual(prune_old_tool_results(msgs, keep_recent=0), 1)

    def test_loop_hook_respects_env_switch(self):
        """外壳那层：NOVA_TOOL_PRUNE=0 必须彻底关掉（出问题能一键回退）"""
        from unittest.mock import MagicMock
        from nova_kernel.core.agent_loop import AgentRunLoop

        loop = AgentRunLoop(MagicMock(), MagicMock(), MagicMock(), MagicMock(), MagicMock())
        loop.messages = [_tool_msg(f"t{i}", 2000) for i in range(4)]

        saved = os.environ.get("NOVA_TOOL_PRUNE")
        try:
            os.environ["NOVA_TOOL_PRUNE"] = "0"
            self.assertEqual(loop._prune_tool_results(), 0)
            os.environ.pop("NOVA_TOOL_PRUNE")
            os.environ["NOVA_TOOL_KEEP_RECENT"] = "1"
            self.assertEqual(loop._prune_tool_results(), 3)
        finally:
            os.environ.pop("NOVA_TOOL_KEEP_RECENT", None)
            if saved is None:
                os.environ.pop("NOVA_TOOL_PRUNE", None)
            else:
                os.environ["NOVA_TOOL_PRUNE"] = saved


if __name__ == "__main__":
    unittest.main()


class BudgetPruneTest(unittest.TestCase):
    """预算制折叠：上下文越大，越狠地折（实测输入中位 48 万 token，输入:输出 318:1）。"""

    def _loop(self, messages):
        from unittest.mock import MagicMock
        from nova_kernel.core.agent_loop import AgentRunLoop
        loop = AgentRunLoop(MagicMock(), MagicMock(), MagicMock(), MagicMock(), MagicMock())
        loop.messages = messages
        return loop

    def _msgs(self, n=20, size=4000):
        from nova_kernel.core.interfaces import Message, Role
        return [Message(role=Role.TOOL, content="x" * size, name=f"t{i}", tool_call_id=str(i))
                for i in range(n)]

    def test_small_context_keeps_default_recent(self):
        loop = self._loop(self._msgs(20, 4000))
        folded = loop._prune_tool_results()
        self.assertEqual(folded, 12, "默认保留最近 8 条（20-8）")

    def test_large_context_folds_harder(self):
        # 20 条 × 90KB ≈ 45 万 token，越过 40 万档：只留最近 1 条
        loop = self._loop(self._msgs(20, 90000))
        folded = loop._prune_tool_results()
        self.assertEqual(folded, 19, "超过 15 万 token 只留最近 1 条原文")

    def test_estimate_counts_tool_arguments(self):
        from nova_kernel.core.interfaces import Message, Role
        loop = self._loop([Message(role=Role.ASSISTANT, content="hi" * 1000)])
        base = loop._estimate_context_tokens()
        self.assertGreater(base, 400)

    def test_budget_follows_soft_cap(self):
        """软上限调低，折叠力度必须跟着收紧。

        以前 budget 写死 20 万，软上限调到 4.8 万后永远够不着，折叠就永远停在
        "保留 8 条 + 头 400 字"——线上实测单次仍在背 6 万 token 历史。
        """
        # 默认软上限 12 万 → budget 9.6 万 → 4 万 token 的上下文走最浅一档
        loop_default = self._loop(self._msgs(20, 8000))
        self.assertEqual(loop_default._prune_tool_results(), 12, "宽预算下保留最近 8 条")

        # 软上限压到 4.8 万 → budget 3.84 万 → 同样的上下文必须折得更狠
        loop_tight = self._loop(self._msgs(20, 8000))
        loop_tight._soft_token_cap = 48000
        self.assertEqual(loop_tight._prune_tool_results(), 17, "收预算后只留最近 3 条")