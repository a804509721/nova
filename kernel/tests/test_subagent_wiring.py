"""子 agent（delegate_task / delegate_batch）接线与执行回归测试。

背景：这两个工具在 ToolRegistry 里一直有 schema，模型也会调；但
``SubAgentManager`` 全仓零实例化、``set_manager`` 全仓零调用，于是
``execute`` 里 ``if not self._manager`` 恒真，每次都返回
"Error: Sub-agent system not initialized."。

接上 manager 之后又连暴三处 ``result.iteration``（字段名是 ``iterations``），
以前全被"未初始化"挡着，永远看不到。

本文件锁三件事：
  1. ``_build_agent`` 必须把 manager 注进两个工具
  2. 注入后 execute 不能返回"未初始化"
  3. 结果汇总不许再抛 AttributeError（字段名对齐）
"""
from __future__ import annotations

import asyncio
import inspect
import os
import unittest
import tempfile
from types import SimpleNamespace

from nova_kernel.core.acp_server import ACPServer, _build_tool_registry
from nova_kernel.core.event_bus import EventBus
from nova_kernel.core.interfaces import AgentConfig, StreamChunk
from nova_kernel.core.memory_manager import MemoryManager
from nova_kernel.core.sub_agent import SubAgentManager

DELEGATE_TOOLS = ("delegate_task", "delegate_batch")


class FakeProvider:
    """不调真模型：一轮直接收尾，用来验证子 agent 的全链路。"""

    def name(self) -> str:
        return "fake"

    def models(self):
        return []

    async def chat(self, messages, tools=None, config=None):
        raise NotImplementedError

    async def stream(self, messages, tools=None, config=None):
        yield StreamChunk(
            delta="已收到任务，结论：OK",
            usage={"input_tokens": 12, "output_tokens": 6},
        )
        yield StreamChunk(done=True, usage={"input_tokens": 12, "output_tokens": 6})


def _make_server(workspace: str) -> ACPServer:
    srv = ACPServer(workspace=workspace)
    srv._tools = _build_tool_registry()
    srv._settings = SimpleNamespace(
        provider=SimpleNamespace(api_key="k", base_url="http://127.0.0.1:9/v1", name="fake", model="fake"),
        max_iterations=3,
        max_tokens=512,
        temperature=0.0,
    )
    return srv


class TestDelegateWiring(unittest.TestCase):
    def test_build_agent_injects_manager(self):
        """_build_agent 必须让两个工具都拿到 SubAgentManager。"""
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            srv = _make_server(tmp)
            srv._build_agent()
            for name in DELEGATE_TOOLS:
                tool = srv._tools.get(name)
                self.assertIsNotNone(tool, f"{name} 没注册")
                self.assertIsInstance(
                    getattr(tool, "_manager", None),
                    SubAgentManager,
                    f"{name} 的 manager 仍是 None —— 插头又拔掉了",
                )

    def test_source_has_wiring(self):
        """锁源码：不能退回"只注册、不注入"。"""
        from nova_kernel.core import acp_server

        src = inspect.getsource(acp_server)
        self.assertIn("SubAgentManager(", src, "缺少 SubAgentManager 实例化")
        self.assertIn("set_manager", src, "缺少 set_manager 注入")

    def test_execute_no_longer_says_uninitialized(self):
        """注入后 execute 不该再回"未初始化"（否则等于没接）。"""
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            srv = _make_server(tmp)
            srv._build_agent()
            tool = srv._tools.get("delegate_task")
            r = asyncio.run(tool.execute({"goal": "随便", "timeout": 3}, {}))
            content = getattr(r, "content", str(r))
            self.assertNotIn("not initialized", content.lower())


class TestDelegateResultFormatting(unittest.TestCase):
    """结果汇总对字段名敏感：写错一个字母就 AttributeError。"""

    def _manager(self, tmp: str) -> SubAgentManager:
        cfg = AgentConfig(model="fake", max_iterations=3, max_tokens=512, temperature=0.0, workspace=tmp)
        return SubAgentManager(FakeProvider(), _build_tool_registry(), EventBus(), MemoryManager(tmp), cfg)

    def test_single_result_renders(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            srv = _make_server(tmp)
            srv._build_agent()
            srv._tools.get("delegate_task").set_manager(self._manager(tmp))
            r = asyncio.run(srv._tools.get("delegate_task").execute({"goal": "算 1+1", "timeout": 10}, {}))
            self.assertFalse(r.is_error, f"派单个任务失败：{r.content[:200]}")
            self.assertIn("Sub-Agent Result", r.content)
            self.assertNotIn("AttributeError", r.content)
            self.assertNotIn("has no attribute", r.content)

    def test_batch_result_renders(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            srv = _make_server(tmp)
            srv._build_agent()
            srv._tools.get("delegate_batch").set_manager(self._manager(tmp))
            r = asyncio.run(
                srv._tools.get("delegate_batch").execute(
                    {"tasks": [{"goal": "A"}, {"goal": "B"}], "timeout": 10}, {}
                )
            )
            self.assertFalse(r.is_error, f"批量派任务失败：{r.content[:200]}")
            self.assertIn("Sub-Agent Results (2 tasks)", r.content)
            self.assertNotIn("has no attribute", r.content)


if __name__ == "__main__":
    unittest.main()
