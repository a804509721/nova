"""结论（verdict）必须是内核自己数出来的，不是模型说的。

这是断臂重构后的承重墙：codex/hermes 兜底删掉、内核成为唯一执行器之后，
"这一轮到底做成了没有"只能由内核回答。以前没人回答这个问题——
模型在正文里写一句"已修改完毕"，外壳就只能当它改完了。

判据：
- 真落盘 / 真跑通命令 → verified
- 只读只聊 → claimed
- 动手了但失败 / 写一半 → incomplete

测试走真实的 run() 主循环（假 provider 只负责喂 chunk，被验的是内核算账），
不 mock get_verdict / _record_evidence 本身。
"""

import asyncio
import os
import tempfile
import unittest
from unittest.mock import MagicMock

from nova_kernel.core.agent_loop import AgentRunLoop
from nova_kernel.core.interfaces import (
    AgentConfig, Message, StreamChunk, ToolCall, ToolResult,
)


class _StubProvider:
    """按预设脚本吐 chunk，模拟模型一轮轮回答。"""

    def __init__(self, turns):
        self._turns = list(turns)
        self.calls = 0

    async def stream(self, messages, tool_schemas, config):
        self.calls += 1
        chunks = self._turns.pop(0) if self._turns else [StreamChunk(delta="", done=True)]
        for c in chunks:
            yield c


class _StubTools:
    def __init__(self, handler):
        self._handler = handler

    def to_openai_schema(self):
        return []

    def list_tools(self):
        return []

    def get(self, name):
        return None

    async def execute(self, name, args, ctx=None):
        return self._handler(name, args)


class _StubBus:
    def __init__(self):
        self.events = []

    async def emit_async(self, name, payload=None):
        self.events.append((name, payload or {}))


class _StubMemory:
    def get_relevant(self, *a, **k):
        return []

    def get_context(self, *a, **k):
        return ""

    def get_system_prompt(self, *a, **k):
        return ""

    def build_context(self, *a, **k):
        return ""


def _loop(turns, handler, workspace):
    cfg = AgentConfig(model="stub", workspace=workspace, max_iterations=6)
    loop = AgentRunLoop(
        _StubProvider(turns), _StubTools(handler), _StubBus(), _StubMemory(), cfg,
    )
    loop._auto_compress_enabled = False
    loop._on_event = _collector(loop)
    return loop


def _collector(loop):
    """把 sink 收集起来，同时断言它不会抛（抛了会打断收尾）。"""
    async def _sink(kind, data):
        loop._seen.append((kind, data))
    return _sink


def _drive(loop, task="把 a.txt 改一下"):
    loop._seen = []
    async def _go():
        async for _ in loop.run(task):
            pass
    asyncio.run(_go())
    return loop


def _turn_tool(name, args):
    return [
        StreamChunk(delta="", tool_calls=[ToolCall(id="c1", name=name, arguments=args)], done=True),
    ]


def _turn_text(text="好了"):
    return [StreamChunk(delta=text, done=True)]


class VerdictTest(unittest.TestCase):
    def test_write_success_is_verified(self):
        tmp = tempfile.mkdtemp()
        path = os.path.join(tmp, "a.txt")
        loop = _loop(
            [_turn_tool("write_file", {"path": path, "content": "hi"}), _turn_text()],
            lambda n, a: ToolResult(content="ok"),
            tmp,
        )
        _drive(loop)
        v = loop.get_verdict()
        self.assertEqual(v["verdict"], "verified", v)
        self.assertEqual(v["wroteFiles"], 1)

    def test_read_only_is_claimed(self):
        tmp = tempfile.mkdtemp()
        loop = _loop(
            [_turn_tool("read_file", {"path": "a.txt"}), _turn_text()],
            lambda n, a: ToolResult(content="file body"),
            tmp,
        )
        _drive(loop)
        v = loop.get_verdict()
        self.assertEqual(v["verdict"], "claimed", v)
        self.assertEqual(v["wroteFiles"], 0)

    def test_pure_chat_is_claimed(self):
        tmp = tempfile.mkdtemp()
        loop = _loop([_turn_text("就是聊聊")], lambda n, a: ToolResult(content="x"), tmp)
        _drive(loop)
        v = loop.get_verdict()
        self.assertEqual(v["verdict"], "claimed", v)
        self.assertIn("纯对话", v["reason"])

    def test_failed_write_is_not_counted_as_written(self):
        tmp = tempfile.mkdtemp()
        loop = _loop(
            [_turn_tool("write_file", {"path": "a.txt", "content": "hi"}), _turn_text()],
            lambda n, a: ToolResult(content="permission denied", is_error=True),
            tmp,
        )
        _drive(loop)
        v = loop.get_verdict()
        self.assertEqual(v["wroteFiles"], 0, v)
        self.assertEqual(v["verdict"], "incomplete", v)

    def test_command_success_is_verified(self):
        tmp = tempfile.mkdtemp()
        loop = _loop(
            [_turn_tool("terminal", {"command": "echo ok"}), _turn_text()],
            lambda n, a: ToolResult(content="ok"),
            tmp,
        )
        _drive(loop)
        v = loop.get_verdict()
        self.assertEqual(v["verdict"], "verified", v)
        self.assertEqual(v["ranCommands"], 1)

    def test_run_emits_verdict_event_before_done(self):
        """收尾必须先把结论发出去：外壳拿到 done 时就该知道做了什么。"""
        tmp = tempfile.mkdtemp()
        loop = _loop([_turn_text("聊聊")], lambda n, a: ToolResult(content="x"), tmp)
        _drive(loop)
        kinds = [k for k, _ in loop._seen]
        self.assertIn("verdict", kinds, kinds)
        payload = dict(loop._seen)["verdict"]
        self.assertEqual(payload["verdict"], "claimed")
        self.assertIn("reason", payload)

    def test_verdict_survives_new_run(self):
        """第二次 run 必须重新记账，不能把上一轮的写入算进来。"""
        tmp = tempfile.mkdtemp()
        loop = _loop(
            [_turn_tool("write_file", {"path": "a.txt", "content": "hi"}), _turn_text(),
             _turn_text("这次只聊")],
            lambda n, a: ToolResult(content="ok"),
            tmp,
        )
        _drive(loop)
        self.assertEqual(loop.get_verdict()["verdict"], "verified")
        _drive(loop, "再聊一句")
        v = loop.get_verdict()
        self.assertEqual(v["verdict"], "claimed", v)
        self.assertEqual(v["wroteFiles"], 0, v)


if __name__ == "__main__":
    unittest.main()
