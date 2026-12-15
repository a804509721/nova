"""流断了以后到底该不该重发：已经吐出内容就不能。

现场事故：微信那场会话单轮输入 330 万–1103 万 token、输出只有 6–18K，
输入:输出 600–1700:1（健康区间 20–50:1）。根因不是上下文大，是
"断了就从头发一遍"——长会话一次重发就是 5 万 token，而用户还会看到
前半段答案重复出现一遍。

规则：
  · 一个 chunk 都没出   → 照旧退避重试（此时重发零成本，纯赚）
  · 已经出过正文/工具   → 立刻停手，抛 PartialStreamError 交给上层收尾
"""

import asyncio
import unittest
from unittest.mock import MagicMock

from nova_kernel.core.agent_loop import AgentRunLoop, PartialStreamError
from nova_kernel.core.interfaces import StreamChunk


class FlakyProvider:
    """第一次（或每次都）吐一半就断的假 provider，同时数自己被调了几次。"""

    def __init__(self, deltas=(), fail_at=None, always_fail_before_output=False):
        self.deltas = list(deltas)
        self.fail_at = fail_at
        self.always_fail_before_output = always_fail_before_output
        self.calls = 0
        self.base_url = "http://fake.local/v1"

    async def stream(self, messages, tools, config):
        self.calls += 1
        if self.always_fail_before_output:
            raise RuntimeError("connection reset by peer")
        for i, d in enumerate(self.deltas):
            if self.fail_at is not None and i == self.fail_at:
                raise RuntimeError("connection reset by peer")
            yield StreamChunk(delta=d)
            # 让出一次事件循环，贴近真实 SSE 的节奏
            await asyncio.sleep(0)
        if self.fail_at is not None and self.fail_at >= len(self.deltas):
            raise RuntimeError("connection reset by peer")


def _make_loop(provider):
    loop = AgentRunLoop(provider, MagicMock(), MagicMock(), MagicMock(), MagicMock())
    loop.retry_base_delay = 0.0  # 测试不睡觉
    return loop


async def _drain(loop):
    out = []
    async for chunk in loop._stream_with_retry([], []):
        out.append(chunk.delta)
    return out


class PartialStreamNoRetryTest(unittest.TestCase):
    def test_partial_output_is_not_retried(self):
        provider = FlakyProvider(deltas=["前半段", "答案", "还有"], fail_at=1)
        loop = _make_loop(provider)

        with self.assertRaises(PartialStreamError) as ctx:
            asyncio.run(_drain(loop))

        # 只发了一次请求：重发等于把同一段 prompt 再算一遍钱
        self.assertEqual(provider.calls, 1)
        self.assertEqual(ctx.exception.emitted_chars, len("前半段"))

    def test_no_output_before_failure_still_retries(self):
        provider = FlakyProvider(always_fail_before_output=True)
        loop = _make_loop(provider)

        with self.assertRaises(RuntimeError):
            asyncio.run(_drain(loop))

        # 一个字都没出，重发是安全的，应该把 max_retries 用满
        self.assertEqual(provider.calls, loop.max_retries)

    def test_clean_stream_passes_through(self):
        provider = FlakyProvider(deltas=["a", "b", "c"])
        loop = _make_loop(provider)

        out = asyncio.run(_drain(loop))
        self.assertEqual(out, ["a", "b", "c"])
        self.assertEqual(provider.calls, 1)


class TruncationFlagTest(unittest.TestCase):
    """流被掐断 / 撞 max_tokens 不能再当"完整回答"静默落库（2026-12-15 事故）。

    现场：用户要一份单文件 HTML，第一轮 16384 token 全花在 reasoning 正文空，
    第二轮源码断在半个 CSS 选择器上，run 却报 rc=0 ok=true，用户毫无察觉。
    根因：provider 不管流怎么结束都 yield done=True（finish_reason=None），
    上层无从分辨"说完"和"被掐断"。
    """

    def test_finish_reason_passes_through_retry(self):
        # provider 的收尾 chunk 带 finish_reason，必须原样透给上层
        from nova_kernel.core.interfaces import StreamChunk as SC
        done = SC(done=True, finish_reason="length")
        self.assertEqual(done.finish_reason, "length")

        class DoneProvider(FlakyProvider):
            async def stream(self, messages, tools, config):
                self.calls += 1
                yield SC(delta="半截源码")
                yield SC(done=True, finish_reason="length")

        loop = _make_loop(DoneProvider())

        async def collect():
            out = []
            async for c in loop._stream_with_retry([], []):
                out.append(c)
            return out

        out = asyncio.run(collect())
        # 收尾 chunk 的 finish_reason 没被 _stream_with_retry 吃掉
        self.assertEqual(out[-1].finish_reason, "length")
        self.assertEqual(out[0].delta, "半截源码")

    def test_default_finish_reason_is_none(self):
        # 普通 delta 不带 finish_reason，不能误判成截断
        from nova_kernel.core.interfaces import StreamChunk as SC
        self.assertIsNone(SC(delta="x").finish_reason)


class SoftCapDefaultTest(unittest.TestCase):
    def test_default_soft_cap_is_24k(self):
        # 4.8 万是"每步都在搬历史"的水位，默认值先收到 24K
        import os
        saved = os.environ.pop("NOVA_CONTEXT_SOFT_CAP", None)
        try:
            loop = _make_loop(FlakyProvider())
            self.assertEqual(loop._soft_token_cap, 24000)
        finally:
            if saved is not None:
                os.environ["NOVA_CONTEXT_SOFT_CAP"] = saved


if __name__ == "__main__":
    unittest.main()
