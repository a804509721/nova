"""最小 MCP stdio server —— 只用来验证 Nova 能不能接第三方 MCP。

不起眼但关键：Nova 的 mcp_client.py 写好很久，_init_mcp 也补过线，但从没有
一个真实第三方 MCP server 被接进来跑过。这个文件就是那个"第三方"。

注意：内核 venv 装的是 mcp 2.x，FastMCP 已改名 MCPServer。
（v1 写法 `from mcp.server.fastmcp import FastMCP` 在 2.x 直接 ImportError）

跑法（由 Nova 的 MCPClient 拉起，不手动跑）：
    python _probe_mcp_server.py
"""

from mcp.server.mcpserver import MCPServer

server = MCPServer("nova-probe")


@server.tool()
def echo_probe(text: str) -> str:
    """把输入原样返回，用来证明 MCP 工具真的注册进了 agent 的工具表。"""
    return f"probe-ok: {text}"


if __name__ == "__main__":
    server.run(transport="stdio")
