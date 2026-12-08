"""MCP 客户端通路回归测试 —— 真起一个 stdio MCP server，真调一次工具。

为什么值得一条测试：``mcp_client.py`` 写了很久，``_init_mcp`` 也补过线，
但从来没有一个真实第三方 MCP server 被接进来跑过。没有这条测试，任何一次
重构把 stdio 分支改坏都不会有人发现 —— MCP 页签照样能"配置"，只是工具
永远进不来。

本条锁三件事：
  1. stdio 子进程能被拉起并完成 initialize 握手
  2. 远端工具被注册进 ToolRegistry（命名 ``mcp_<server>_<tool>``）
  3. 注册后的工具能被真实调用并拿到远端返回值

顺带记一个已知缺陷（不阻断）：shutdown 时 anyio 会报
"Attempted to exit cancel scope in a different task than it was entered in"
—— 因为 connect 与 shutdown 不在同一个 task。实测子进程仍会被回收（不会
留僵尸），所以只当日志噪音处理，不在测试里断言。
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest

from nova_kernel.core.event_bus import EventBus
from nova_kernel.core.tool_registry import ToolRegistry

HERE = os.path.dirname(os.path.abspath(__file__))
STUB = os.path.join(HERE, "fixtures", "mcp_stub_server.py")


def _mcp_available() -> bool:
    try:
        import mcp.client.stdio  # noqa: F401

        return True
    except Exception:
        return False


@unittest.skipUnless(_mcp_available(), "mcp SDK 未安装")
class TestMcpStdioRoundTrip(unittest.TestCase):
    def test_connect_register_call(self):
        from nova_kernel.core.mcp_client import MCPClient

        async def run():
            reg = ToolRegistry(EventBus())
            client = MCPClient(reg, None)
            cfg = {
                "stub": {
                    "command": sys.executable,
                    "args": [STUB],
                    "env": {},
                    "timeout": 30,
                    "connect_timeout": 30,
                }
            }
            try:
                await asyncio.wait_for(client.connect_all(cfg), timeout=60)
                names = [e.tool.name() for e in reg.list_entries()]
                self.assertIn("mcp_stub_echo_probe", names, f"远端工具没注册：{names}")

                tool = reg.get("mcp_stub_echo_probe")
                res = await asyncio.wait_for(tool.execute({"text": "hello"}, {}), timeout=30)
                self.assertIn("probe-ok: hello", str(getattr(res, "content", res)))
            finally:
                try:
                    await asyncio.wait_for(client.shutdown(), timeout=20)
                except Exception:
                    pass  # cancel scope 噪音，见文件头

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
