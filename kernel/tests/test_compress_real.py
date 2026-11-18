"""压缩必须真的执行、并把结果写回主循环。

现场事故（2026-11-18 评审，源码实锤）：
`context_compressor.compress()` 的真实签名只有 `(messages, strategy, focus)`，
但 `agent_loop._maybe_compress` 与 `compact_context` 都传了不存在的
`target_ratio=0.5, preserve_recent=10` —— 每次调用必抛 TypeError，
又被 `except Exception` 吞成一行 warning。

更隐蔽的第二层：即便签名对了，`compress()` 返回的是**新列表**，
两个调用点从来没写回 `self.messages`，所以压缩等于零 —— 长会话继续
带着超窗 prompt 跑，模型丢掉系统提示却以为自己还记得。

这个测试文件的存在本身就是为了防止它再退化成"签名对但白压"。
"""

import asyncio
import unittest
from unittest.mock import MagicMock, AsyncMock

from nova_kernel.core.agent_loop import AgentRunLoop
from nova_kernel.core.context_compressor import ContextCompressor
from nova_kernel.core.interfaces import Message


def _make_loop(context_length: int = 1000) -> AgentRunLoop:
    loop = AgentRunLoop(MagicMock(), MagicMock(), MagicMock(), MagicMock(), MagicMock())
    loop._context_length = context_length
    loop._compact_threshold = 0.80
    loop._auto_compress_enabled = True
    loop._context_compressor = None
    loop._on_event = AsyncMock()
    return loop


def _long_messages(n: int = 40) -> list[Message]:
    # 中文长文本：tiktoken/CJK 估算下每条约 100+ token，40 条远超 1000*0.8 阈值
    body = "这是一段用于触发上下文压缩的中文内容，需要足够长才能越过阈值。" * 6
    return [
        Message(role="user" if i % 2 == 0 else "assistant", content=body)
        for i in range(n)
    ]


class CompressWriteBackTest(unittest.TestCase):
    def test_compress_actually_shrinks_and_writes_back(self):
        """压缩后 message 数下降、token 真下降 —— 证明不是空转。"""
        loop = _make_loop()
        loop.messages = _long_messages()
        tokens_before = ContextCompressor.estimate_messages_tokens(loop.messages)
        self.assertGreater(tokens_before, loop._context_length * loop._compact_threshold,
                           "测试数据必须真的越过阈值，否则测的是'没触发'")

        asyncio.run(loop._maybe_compress())

        tokens_after = ContextCompressor.estimate_messages_tokens(loop.messages)
        self.assertLess(len(loop.messages), 40, "压缩后消息条数必须下降（写回生效）")
        self.assertLess(tokens_after, tokens_before, "压缩后 token 必须真下降")

    def test_compress_call_does_not_pass_phantom_kwargs(self):
        """钉住调用契约：不许再传 target_ratio / preserve_recent。"""
        loop = _make_loop()
        loop.messages = _long_messages()
        loop._context_compressor = ContextCompressor(
            provider=loop.provider, context_length=loop._context_length,
        )

        seen = {}
        original = loop._context_compressor.compress

        async def spy(messages, *args, **kwargs):
            seen["kwargs"] = dict(kwargs)
            return await original(messages, *args, **kwargs)

        loop._context_compressor.compress = spy
        asyncio.run(loop._maybe_compress())

        self.assertIn("kwargs", seen, "压缩器必须真的被调用")
        self.assertNotIn("target_ratio", seen["kwargs"], "compress() 不接受 target_ratio")
        self.assertNotIn("preserve_recent", seen["kwargs"], "compress() 不接受 preserve_recent")

    def test_manual_compaction_writes_back(self):
        """compact_context 也必须写回（超窗自救依赖它）。"""
        loop = _make_loop()
        loop.messages = _long_messages()
        tokens_before = ContextCompressor.estimate_messages_tokens(loop.messages)

        stats = asyncio.run(loop.compact_context())

        tokens_after = ContextCompressor.estimate_messages_tokens(loop.messages)
        self.assertIsNotNone(stats, "压缩统计不该为空")
        self.assertLess(tokens_after, tokens_before, "手动压缩后 token 必须真下降")
        self.assertLess(len(loop.messages), 40, "手动压缩后消息条数必须下降")


if __name__ == "__main__":
    unittest.main()
