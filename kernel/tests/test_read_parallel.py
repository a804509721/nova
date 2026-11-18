"""只读工具并发：省的是等待，不是顺序

背景：hermes 一批最多 8 个工具并发（`_MAX_TOOL_WORKERS`），我们串行。
实测工具耗时只占整轮 10%，但**回合数**才是成本——并发把"等 IO"压掉，
同一批 5 个 read_file 不该排成队。

切法（为什么不是全量并发）：
  审批、前置/后置钩子、取证、落库都有顺序语义；能并行的只有"执行"这一段。
  所以并发只覆盖**只读白名单**（read_file / search_files / list_directory /
  view_image / web_fetch …），写操作与审批类绝不进这里。

验收：
  1. 5 个 0.2s 的只读工具：总耗时 < 串行的一半
  2. 结果按 tool_call_id 对应正确，顺序不乱
  3. 写操作（terminal / write_file）与不在白名单的工具不预取
  4. NOVA_TOOL_WORKERS=1 时完全退化为串行
"""

import asyncio
import os
import time
import unittest

from nova_kernel.core.interfaces import ToolCall


class _Slow:
    """假工具：sleep delay 秒后返回自己的名字。needs_approval=False。"""

    def __init__(self, name, delay=0.2, record=None):
        self._name = name
        self._delay = delay
        self._record = record

    def name(self):
        return self._name

    def needs_approval(self):
        return False

    async def execute(self, args, context=None):
        if self._record is not None:
            self._record.append((self._name, time.monotonic()))
        await asyncio.sleep(self._delay)
        return f"{self._name}-done"


class _Tools:
    def __init__(self, tools):
        self._m = {t.name(): t for t in tools}

    def get(self, name):
        return self._m.get(name)

    async def execute(self, name, args=None, context=None):
        return await self._m[name].execute(args or {}, context)


def _loop(tools, workers=None):
    from unittest.mock import MagicMock
    from nova_kernel.core.agent_loop import AgentRunLoop

    if workers is None:
        os.environ.pop("NOVA_TOOL_WORKERS", None)
    else:
        os.environ["NOVA_TOOL_WORKERS"] = str(workers)
    loop = AgentRunLoop(MagicMock(), tools, MagicMock(), MagicMock(), MagicMock())
    loop.config.workspace = "/tmp"
    return loop


def _calls(names):
    return [ToolCall(id=f"c{i}", name=n, arguments={}) for i, n in enumerate(names)]


class ReadParallelTest(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("NOVA_TOOL_WORKERS", None)

    def test_parallel_is_faster_than_serial(self):
        names = ["read_file", "search_files", "list_directory", "view_image", "web_fetch"]
        tools = _Tools([_Slow(n) for n in names])
        loop = _loop(tools, workers=4)
        calls = _calls(names)

        t0 = time.monotonic()
        out = asyncio.run(loop._prefetch_read_tools(calls))
        elapsed = time.monotonic() - t0

        self.assertEqual(len(out), 5, "5 个都应预取到")
        self.assertLess(elapsed, 0.5, f"并发应远快于串行 1.0s，实测 {elapsed:.2f}s")

    def test_results_map_to_correct_call_ids(self):
        names = ["read_file", "search_files", "list_directory"]
        tools = _Tools([_Slow(n) for n in names])
        loop = _loop(tools, workers=3)
        calls = _calls(names)
        out = asyncio.run(loop._prefetch_read_tools(calls))
        for i, n in enumerate(names):
            self.assertEqual(out[f"c{i}"], f"{n}-done")

    def test_write_tools_never_prefetched(self):
        names = ["read_file", "terminal", "read_file"]   # 中间夹写操作 → 两段各只有 1 个
        tools = _Tools([_Slow(n) for n in names])
        rec = []
        tools = _Tools([_Slow(n, 0.05, rec) for n in names])
        loop = _loop(tools, workers=4)
        out = asyncio.run(loop._prefetch_read_tools(_calls(names)))
        self.assertEqual(out, {}, "被写操作打断的单个只读调用不该预取")
        self.assertEqual([n for n, _ in rec], [], "一个都不该执行")

    def test_workers_one_disables_prefetch(self):
        names = ["read_file", "read_file", "read_file"]
        tools = _Tools([_Slow(n, 0.05) for n in names])
        loop = _loop(tools, workers=1)
        self.assertEqual(asyncio.run(loop._prefetch_read_tools(_calls(names))), {})

    def test_two_consecutive_reads_do_parallel(self):
        names = ["read_file", "read_file"]
        rec = []
        tools = _Tools([_Slow(n, 0.2, rec) for n in names])
        loop = _loop(tools, workers=4)
        t0 = time.monotonic()
        out = asyncio.run(loop._prefetch_read_tools(_calls(names)))
        elapsed = time.monotonic() - t0
        self.assertEqual(len(out), 2)
        self.assertLess(elapsed, 0.35, "两个 0.2s 的工具应并行完成")


if __name__ == "__main__":
    unittest.main()
