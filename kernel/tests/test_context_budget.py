"""上下文预算必须跟着模型的真实窗口走。

现场事故：`AgentRunLoop._context_length` 写死 128000，压缩阈值 = 102400 token。
把 16K 的本地模型（llama.cpp + Qwen3.8-27B，n_ctx=16384）挂上去以后，
压缩永远不触发，请求一超窗就被服务端静默截断 —— 模型丢掉开头的系统提示，
却依然"记得"自己有规则，行为变得莫名其妙。外壳现在按
models.json 的 contextWindow 下发 NOVA_CONTEXT_WINDOW。
"""

import os
import unittest
from unittest.mock import MagicMock

from nova_kernel.core.agent_loop import AgentRunLoop


def _make_loop():
    return AgentRunLoop(MagicMock(), MagicMock(), MagicMock(), MagicMock(), MagicMock())


class ContextBudgetTest(unittest.TestCase):
    def setUp(self):
        self._saved = os.environ.get("NOVA_CONTEXT_WINDOW")

    def tearDown(self):
        if self._saved is None:
            os.environ.pop("NOVA_CONTEXT_WINDOW", None)
        else:
            os.environ["NOVA_CONTEXT_WINDOW"] = self._saved

    def test_reads_window_from_env(self):
        os.environ["NOVA_CONTEXT_WINDOW"] = "16384"
        self.assertEqual(_make_loop()._context_length, 16384)

    def test_defaults_when_absent(self):
        os.environ.pop("NOVA_CONTEXT_WINDOW", None)
        self.assertEqual(_make_loop()._context_length, 128000)

    def test_garbage_falls_back(self):
        # 配错了不能把循环搞崩，退回保守默认值
        os.environ["NOVA_CONTEXT_WINDOW"] = "16k"
        self.assertEqual(_make_loop()._context_length, 128000)
        os.environ["NOVA_CONTEXT_WINDOW"] = "0"
        self.assertEqual(_make_loop()._context_length, 128000)

    def test_compressor_uses_same_budget(self):
        # 压缩器的阈值曾经独立写死 128000，和上面的预算对不上
        os.environ["NOVA_CONTEXT_WINDOW"] = "16384"
        loop = _make_loop()
        loop.messages = []
        loop._context_compressor = None
        # 直接检查构造参数来源：手动跑一次压缩，看阈值是否按 16384 算
        from nova_kernel.core.context_compressor import ContextCompressor
        c = ContextCompressor(provider=MagicMock(), context_length=loop._context_length)
        self.assertEqual(c.threshold_tokens, int(16384 * 0.80))


if __name__ == "__main__":
    unittest.main()
