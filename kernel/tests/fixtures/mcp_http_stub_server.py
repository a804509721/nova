"""可用于 streamable-HTTP 传输回测的 MCP 服务端桩。

用独立子进程起，避免与客户端共用事件循环。只依赖 SDK，不引入第三方服务。
"""

import sys

from mcp.server.mcpserver import MCPServer

server = MCPServer("http-stub")


@server.tool()
def echo_probe(text: str) -> str:
    """回显文本，用于验证工具发现与调用。"""
    return f"probe-ok: {text}"


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8931
    server.run(transport="streamable-http", host="127.0.0.1", port=port)
