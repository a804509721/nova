"""远程 MCP（streamable HTTP）通路回归测试。

背景：内核原先 `from mcp.client.streamable_http import streamablehttp_client`，
而 SDK 已改名为 `streamable_http_client`，且 `headers=` 换成 `http_client=`，
返回值也从三元组变二元组。导入失败被 try/except 吞掉，于是
`_MCP_STREAMABLE_HTTP_AVAILABLE` 恒为 False，所有 url 型 MCP 服务静默退到
SSE —— 而现代远程 MCP 服务只提供 streamable HTTP，退化即连不上。

这组测试锁住四件事：传输可用性、探测结果、连接成功、工具可调用。
"""

import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

from nova_kernel.core import mcp_client as m

FIXTURE = Path(__file__).parent / "fixtures" / "mcp_http_stub_server.py"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _wait_port(port: int, timeout: float = 30.0) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                return True
        except OSError:
            time.sleep(0.3)
    return False


@pytest.fixture()
def http_stub():
    port = _free_port()
    proc = subprocess.Popen(
        [sys.executable, str(FIXTURE), str(port)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    try:
        assert _wait_port(port), "桩服务未能在限时内监听端口"
        yield port
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()


def test_streamable_http_transport_available():
    """传输必须真的可用；不可用就等于所有远程 MCP 服务全废。"""
    assert m._MCP_STREAMABLE_HTTP_AVAILABLE is True
    assert m._STREAMABLE_HTTP_API in ("http_client", "headers")


def test_url_config_detects_streamable_http():
    """url 型配置必须判为 streamable_http，不许退到 SSE。"""
    conn = m.MCPServerConnection("t", {"url": "https://example.com/mcp"})
    assert conn._detect_transport() == "streamable_http"


def test_sse_only_when_suffix_matches():
    """只有显式 /sse 后缀才走 SSE，否则一律 streamable HTTP。"""
    conn = m.MCPServerConnection("t", {"url": "https://example.com/sse"})
    assert conn._detect_transport() == "sse"


def test_connect_discovers_tools(http_stub):
    """端到端：连本地桩服务，能发现工具。"""
    import asyncio

    conn = m.MCPServerConnection(
        "stub",
        {"url": f"http://127.0.0.1:{http_stub}/mcp", "max_retries": 1, "connect_timeout": 25},
    )

    async def run():
        try:
            await conn.connect()
            assert conn.is_connected
            return [t.get("name") for t in conn.tools]
        finally:
            await conn.disconnect()

    names = asyncio.run(run())
    assert "echo_probe" in names


def test_call_tool_roundtrip(http_stub):
    """端到端：工具能真的被调用并带回结果（验证 headers 与解包都没坏）。"""
    import asyncio

    conn = m.MCPServerConnection(
        "stub",
        {"url": f"http://127.0.0.1:{http_stub}/mcp", "max_retries": 1, "connect_timeout": 25},
    )

    async def run():
        try:
            await conn.connect()
            return await conn.call_tool("echo_probe", {"text": "hello"})
        finally:
            await conn.disconnect()

    result = asyncio.run(run())
    text = str(result)
    assert "probe-ok: hello" in text


def test_custom_headers_do_not_break_connect(http_stub):
    """带 Authorization 头连接（静态 token 方案的典型形态）不应抛异常。"""
    import asyncio

    conn = m.MCPServerConnection(
        "stub-auth",
        {
            "url": f"http://127.0.0.1:{http_stub}/mcp",
            "headers": {"Authorization": "Bearer test-token-123"},
            "max_retries": 1,
            "connect_timeout": 25,
        },
    )

    async def run():
        try:
            await conn.connect()
            return conn.is_connected
        finally:
            await conn.disconnect()

    assert asyncio.run(run()) is True
