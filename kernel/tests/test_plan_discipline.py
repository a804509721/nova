"""事中规划纪律（G4-C）回归测试（只依赖标准库）。

纪律三件，全部走真实 run() 主循环（假 provider 只负责喂 chunk，与
test_verdict_evidence 同范式），不 mock agent_loop 的判断逻辑本身：

1. 多步任务（>= _PLAN_REMIND_AFTER 次工具调用）从未提交 update_plan
   → 内部提醒恰好一次（不进用户可见流、不进正文，只是上下文里的 USER 消息）；
2. 纯问答 / 少量工具调用的任务绝不被打扰；
3. 收尾对账：plan 快照有 pending/in_progress 遗留 → 通知通道亮事实；
   全部 completed → 无事发生。
"""
import asyncio
import os
import tempfile
import unittest

from nova_kernel.core.agent_loop import AgentRunLoop, _PLAN_REMINDER, _PLAN_REMIND_AFTER
from nova_kernel.core.interfaces import (
    AgentConfig, Message, Role, StreamChunk, ToolCall, ToolResult,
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


def _loop(turns, handler, workspace, max_iterations=16):
    cfg = AgentConfig(model="stub", workspace=workspace, max_iterations=max_iterations)
    loop = AgentRunLoop(
        _StubProvider(turns), _StubTools(handler), _StubBus(), _StubMemory(), cfg,
    )
    loop._auto_compress_enabled = False

    async def _sink(kind, data):
        loop._seen.append((kind, data))

    loop._on_event = _sink
    loop._seen = []

    notices = []

    async def _notice_spy(text):
        notices.append(text)

    loop._emit_notice = _notice_spy
    loop._notices = notices
    return loop


def _drive(loop, task="把 a.txt 改一下"):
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


def _count_reminder(loop):
    return sum(
        1 for m in loop.messages
        if m.role == Role.USER and m.content == _PLAN_REMINDER
    )


class PlanReminderTest(unittest.TestCase):
    """纪律 1：多步任务没建 plan → 提醒一次。"""

    def test_multi_step_without_plan_gets_exactly_one_reminder(self):
        tmp = tempfile.mkdtemp()
        turns = [_turn_tool("fake_tool", {"x": 1}) for _ in range(_PLAN_REMIND_AFTER)]
        turns.append(_turn_text())  # 模型收尾
        turns.append(_turn_text())  # 提醒后的第二答
        loop = _loop(turns, lambda n, a: ToolResult(content="ok"), tmp)
        _drive(loop)
        self.assertEqual(_count_reminder(loop), 1, "应提醒恰好一次")
        self.assertTrue(loop._plan_reminded_once)
        self.assertEqual(loop._tool_calls_this_run, _PLAN_REMIND_AFTER)
        # run 正常收尾，verdict 事件发出去了
        self.assertIn("verdict", [k for k, _ in loop._seen])

    def test_reminder_fires_only_once_even_if_model_keeps_stopping(self):
        tmp = tempfile.mkdtemp()
        turns = [_turn_tool("fake_tool", {"x": 1}) for _ in range(_PLAN_REMIND_AFTER)]
        turns += [_turn_text(), _turn_text(), _turn_text()]  # 连续三轮只动嘴
        loop = _loop(turns, lambda n, a: ToolResult(content="ok"), tmp)
        _drive(loop)
        self.assertEqual(_count_reminder(loop), 1, "提醒过一次就不再纠缠")

    def test_plan_submitted_means_no_reminder(self):
        tmp = tempfile.mkdtemp()
        steps = [
            {"title": "A", "status": "completed"},
            {"title": "B", "status": "in_progress"},
        ]
        turns = [_turn_tool("update_plan", {"steps": steps})]
        turns += [_turn_tool("fake_tool", {"x": 1}) for _ in range(_PLAN_REMIND_AFTER + 1)]
        turns.append(_turn_text())
        loop = _loop(turns, lambda n, a: ToolResult(content="ok"), tmp)
        _drive(loop)
        self.assertEqual(_count_reminder(loop), 0, "提交过 plan 就不该提醒")
        self.assertEqual(loop._plan_steps, steps, "plan 快照必须原样记账")
        self.assertEqual(loop._tool_calls_this_run, _PLAN_REMIND_AFTER + 2)


class PlanQuietTest(unittest.TestCase):
    """纪律 2：不该打扰的场景绝不打扰。"""

    def test_pure_chat_never_reminded(self):
        tmp = tempfile.mkdtemp()
        loop = _loop([_turn_text("就是聊聊")], lambda n, a: ToolResult(content="x"), tmp)
        _drive(loop)
        self.assertEqual(_count_reminder(loop), 0)
        self.assertFalse(loop._plan_reminded_once)

    def test_few_tool_calls_never_reminded(self):
        tmp = tempfile.mkdtemp()
        turns = [_turn_tool("fake_tool", {"x": 1}) for _ in range(_PLAN_REMIND_AFTER - 1)]
        turns.append(_turn_text())
        loop = _loop(turns, lambda n, a: ToolResult(content="ok"), tmp)
        _drive(loop)
        self.assertEqual(_count_reminder(loop), 0, "不足阈值不该提醒")


class PlanReconcileTest(unittest.TestCase):
    """纪律 3：收尾对账 plan 遗留，走通知通道。"""

    def test_leftover_plan_produces_notice(self):
        tmp = tempfile.mkdtemp()
        steps = [
            {"title": "已完成步骤", "status": "completed"},
            {"title": "没做完的步骤", "status": "in_progress"},
        ]
        loop = _loop(
            [_turn_tool("update_plan", {"steps": steps}), _turn_text()],
            lambda n, a: ToolResult(content="ok"), tmp,
        )
        _drive(loop)
        hit = [n for n in loop._notices if "收尾对账" in n]
        self.assertEqual(len(hit), 1, f"应有一条收尾对账通知: {loop._notices}")
        self.assertIn("1 步未完成", hit[0])
        self.assertIn("没做完的步骤", hit[0])

    def test_completed_plan_produces_no_notice(self):
        tmp = tempfile.mkdtemp()
        steps = [
            {"title": "A", "status": "completed"},
            {"title": "B", "status": "completed"},
        ]
        loop = _loop(
            [_turn_tool("update_plan", {"steps": steps}), _turn_text()],
            lambda n, a: ToolResult(content="ok"), tmp,
        )
        _drive(loop)
        self.assertFalse([n for n in loop._notices if "收尾对账" in n])

    def test_no_plan_produces_no_notice(self):
        tmp = tempfile.mkdtemp()
        loop = _loop([_turn_text("聊聊")], lambda n, a: ToolResult(content="x"), tmp)
        _drive(loop)
        self.assertFalse([n for n in loop._notices if "收尾对账" in n])


if __name__ == "__main__":
    unittest.main()
