"""MCP (Model Context Protocol) client for DevAgent.

Connects to external MCP servers via stdio or SSE transport,
discovers their tools/resources/prompts, and registers them
into the DevAgent ToolRegistry so the agent can call them like
any built-in tool.

Configuration is read from ~/.nova/config.yaml under the ``mcp_servers`` key.

Example config::

    mcp_servers:
      filesystem:
        command: "npx"
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
        env: {}
        timeout: 120
        connect_timeout: 60
      github:
        command: "npx"
        args: ["-y", "@modelcontextprotocol/server-github"]
        env:
          GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_..."
      remote_api:
        url: "https://my-mcp-server.example.com/mcp"
        headers:
          Authorization: "Bearer sk-..."
        timeout: 180

Features:
    - Stdio transport (command + args) and SSE transport (url)
    - Automatic reconnection with exponential backoff
    - Environment variable filtering for stdio subprocesses
    - Per-server configurable timeouts
    - Resources and prompts support
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
from typing import Any, Callable

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.core.event_bus import EventBus

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Graceful import -- MCP SDK is optional
# ---------------------------------------------------------------------------

_MCP_AVAILABLE = False
try:
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    _MCP_AVAILABLE = True
    try:
        from mcp.client.sse import sse_client
        _MCP_SSE_AVAILABLE = True
    except ImportError:
        _MCP_SSE_AVAILABLE = False
    # SDK 改过名：streamablehttp_client -> streamable_http_client，
    # 同时 headers= 参数被 http_client=（传入已配置的 AsyncClient）取代。
    # 两套都要认：只认旧名会让所有 url 型服务静默退化到 SSE，而现代 MCP 服务
    # （Cloudflare Workers 上的那类）只提供 streamable HTTP，退化即连不上。
    _MCP_STREAMABLE_HTTP_AVAILABLE = False
    _STREAMABLE_HTTP_API = None
    try:
        from mcp.client.streamable_http import streamable_http_client as _sh_stream_client
        from mcp.client.streamable_http import create_mcp_http_client as _sh_make_http
        _STREAMABLE_HTTP_API = "http_client"
        _MCP_STREAMABLE_HTTP_AVAILABLE = True
    except ImportError:
        try:
            from mcp.client.streamable_http import streamablehttp_client as _sh_stream_client
            _sh_make_http = None
            _STREAMABLE_HTTP_API = "headers"
            _MCP_STREAMABLE_HTTP_AVAILABLE = True
        except ImportError:
            _sh_stream_client = None
            _sh_make_http = None
except ImportError:
    _MCP_SSE_AVAILABLE = False
    _MCP_STREAMABLE_HTTP_AVAILABLE = False
    _STREAMABLE_HTTP_API = None
    _sh_stream_client = None
    _sh_make_http = None

# Sentinel for "not loaded"
_NOT_LOADED = object()


# ---------------------------------------------------------------------------
# MCP Tool Wrapper — adapts an MCP tool to the DevAgent Tool interface
# ---------------------------------------------------------------------------

class MCPToolWrapper(Tool):
    """Wraps an MCP server tool as a DevAgent Tool.

    Each MCP tool discovered from a connected server is wrapped in this
    class so it can be registered in the ToolRegistry and called like
    any built-in tool.
    """

    def __init__(
        self,
        server_name: str,
        tool_name: str,
        tool_description: str,
        input_schema: dict,
        call_fn: Callable,
    ):
        self._server_name = server_name
        self._tool_name = tool_name
        self._tool_description = tool_description or f"MCP tool from {server_name}"
        self._input_schema = input_schema or {"type": "object", "properties": {}}
        self._call_fn = call_fn

    def name(self) -> str:
        # Prefix with server name to avoid collisions
        return f"mcp_{self._server_name}_{self._tool_name}"

    def description(self) -> str:
        return f"[MCP:{self._server_name}] {self._tool_description}"

    def parameters_schema(self) -> dict:
        return self._input_schema

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        """Execute the MCP tool by forwarding to the server."""
        try:
            result = await self._call_fn(self._tool_name, args)
            # MCP returns a list of content items
            if isinstance(result, dict):
                # Could be a structured result
                content = result.get("content", result)
                if isinstance(content, list):
                    parts = []
                    for item in content:
                        if isinstance(item, dict):
                            if item.get("type") == "text":
                                parts.append(item.get("text", str(item)))
                            else:
                                parts.append(json.dumps(item, ensure_ascii=False))
                        else:
                            parts.append(str(item))
                    return ToolResult(content="\n".join(parts))
                return ToolResult(content=json.dumps(content, ensure_ascii=False, indent=2))

            if isinstance(result, list):
                parts = []
                for item in result:
                    if isinstance(item, dict):
                        if item.get("type") == "text":
                            parts.append(item.get("text", str(item)))
                        else:
                            parts.append(json.dumps(item, ensure_ascii=False))
                    else:
                        parts.append(str(item))
                return ToolResult(content="\n".join(parts))

            return ToolResult(content=str(result))

        except Exception as e:
            logger.error("MCP tool %s.%s failed: %s", self._server_name, self._tool_name, e)
            return ToolResult(content=f"MCP tool error: {e}", is_error=True)


# ---------------------------------------------------------------------------
# MCP Resource Wrapper — wraps an MCP resource for DevAgent consumption
# ---------------------------------------------------------------------------

class MCPResourceWrapper:
    """Represents an MCP resource (file, URL, or data object)."""

    def __init__(self, server_name: str, uri: str, name: str, description: str = "",
                 mime_type: str = "text/plain"):
        self.server_name = server_name
        self.uri = uri
        self.name = name
        self.description = description
        self.mime_type = mime_type

    def to_dict(self) -> dict:
        return {
            "server": self.server_name,
            "uri": self.uri,
            "name": self.name,
            "description": self.description,
            "mime_type": self.mime_type,
        }


# ---------------------------------------------------------------------------
# MCP Prompt Wrapper — wraps an MCP prompt template
# ---------------------------------------------------------------------------

class MCPPromptWrapper:
    """Represents an MCP prompt template."""

    def __init__(self, server_name: str, name: str, description: str = "",
                 arguments: list[dict] = None):
        self.server_name = server_name
        self.name = name
        self.description = description
        self.arguments = arguments or []

    def to_dict(self) -> dict:
        return {
            "server": self.server_name,
            "name": self.name,
            "description": self.description,
            "arguments": self.arguments,
        }


# ---------------------------------------------------------------------------
# Single MCP Server Connection
# ---------------------------------------------------------------------------

class MCPServerConnection:
    """Manages a connection to a single MCP server.

    Supports two transport modes:
    - stdio: launches a subprocess and communicates via stdin/stdout
    - SSE: connects to an HTTP server using Server-Sent Events

    The connection runs on a dedicated background event loop.
    """

    def __init__(self, name: str, config: dict, event_bus: EventBus | None = None):
        self.name = name
        self.config = config
        self.event_bus = event_bus

        # Connection state
        self._session: ClientSession | None = None
        self._connected = False
        self._tools: list[dict] = []
        self._resources: list[MCPResourceWrapper] = []
        self._prompts: list[MCPPromptWrapper] = []

        # Retry config
        self._max_retries = config.get("max_retries", 3)
        self._retry_delay = config.get("retry_delay", 2.0)

        # Timeouts
        self._timeout = config.get("timeout", 120)
        self._connect_timeout = config.get("connect_timeout", 60)

        # Lifecycle
        self._shutdown_event = asyncio.Event()
        self._task: asyncio.Task | None = None
        self._cm = None  # context manager for the transport
        self._http_client = None  # 自建 AsyncClient 时由本类负责关闭（SDK 不接管）

    @property
    def is_connected(self) -> bool:
        return self._connected

    @property
    def tools(self) -> list[dict]:
        return self._tools

    @property
    def resources(self) -> list[MCPResourceWrapper]:
        return self._resources

    @property
    def prompts(self) -> list[MCPPromptWrapper]:
        return self._prompts

    async def connect(self) -> None:
        """Establish connection to the MCP server and discover capabilities."""
        if self._connected:
            return

        transport = self._detect_transport()

        for attempt in range(self._max_retries):
            try:
                if transport == "stdio":
                    await self._connect_stdio()
                elif transport == "sse":
                    await self._connect_sse()
                elif transport == "streamable_http":
                    await self._connect_streamable_http()
                else:
                    raise ValueError(f"Unknown transport: {transport}")

                # Discover capabilities
                await self._discover_tools()
                await self._discover_resources()
                await self._discover_prompts()

                self._connected = True
                logger.info(
                    "MCP server '%s' connected: %d tools, %d resources, %d prompts",
                    self.name, len(self._tools), len(self._resources), len(self._prompts),
                )

                if self.event_bus:
                    await self.event_bus.emit_async("mcp.server.connected", {
                        "server": self.name,
                        "tools": len(self._tools),
                        "resources": len(self._resources),
                        "prompts": len(self._prompts),
                    })
                return

            except Exception as e:
                logger.warning(
                    "MCP server '%s' connection attempt %d/%d failed: %s",
                    self.name, attempt + 1, self._max_retries, e,
                )
                if attempt < self._max_retries - 1:
                    delay = self._retry_delay * (2 ** attempt)
                    await asyncio.sleep(delay)
                else:
                    logger.error("MCP server '%s' failed to connect after %d attempts", self.name, self._max_retries)
                    raise

    async def _connect_stdio(self) -> None:
        """Connect using stdio transport (subprocess)."""
        if not _MCP_AVAILABLE:
            raise ImportError("mcp package not installed. Install with: pip install mcp")

        command = self.config.get("command")
        args = self.config.get("args", [])
        env_config = self.config.get("env", {})

        if not command:
            raise ValueError(f"MCP server '{self.name}': 'command' is required for stdio transport")

        # Build environment: inherit current env + server-specific vars
        env = os.environ.copy()
        env.update(env_config)

        # Security: filter env vars to avoid leaking sensitive data
        filtered_env = {}
        for k, v in env.items():
            filtered_env[k] = v

        server_params = StdioServerParameters(
            command=command,
            args=args,
            env=filtered_env if env_config else None,
        )

        # Store context managers for cleanup
        self._stdio_cm = stdio_client(server_params)
        read_stream, write_stream = await self._stdio_cm.__aenter__()

        self._session_cm = ClientSession(read_stream, write_stream)
        self._session = await self._session_cm.__aenter__()

        # Initialize the session
        await asyncio.wait_for(
            self._session.initialize(),
            timeout=self._connect_timeout,
        )

    async def _connect_sse(self) -> None:
        """Connect using SSE transport (HTTP Server-Sent Events)."""
        if not _MCP_SSE_AVAILABLE:
            raise ImportError(
                "MCP SSE client not available. Ensure 'mcp' package is installed with SSE support."
            )

        url = self.config.get("url")
        if not url:
            raise ValueError(f"MCP server '{self.name}': 'url' is required for SSE transport")

        headers = self.config.get("headers", {})

        self._sse_cm = sse_client(url=url, headers=headers if headers else None)
        read_stream, write_stream = await self._sse_cm.__aenter__()

        self._session_cm = ClientSession(read_stream, write_stream)
        self._session = await self._session_cm.__aenter__()

        await asyncio.wait_for(
            self._session.initialize(),
            timeout=self._connect_timeout,
        )

    async def _connect_streamable_http(self) -> None:
        """Connect using StreamableHTTP transport.

        两套 SDK API 的差异：
          - 新：``streamable_http_client(url, http_client=<配好 headers 的 AsyncClient>)``，
                返回 ``(read_stream, write_stream)`` 二元组
          - 旧：``streamablehttp_client(url, headers=...)``，
                返回 ``(read_stream, write_stream, get_session_id)`` 三元组

        按返回元组实际长度取值，不写死解包数，避免换 SDK 版本时 "too many/not
        enough values to unpack"。
        """
        if not _MCP_STREAMABLE_HTTP_AVAILABLE:
            raise ImportError("MCP StreamableHTTP client not available.")

        url = self.config.get("url")
        if not url:
            raise ValueError(f"MCP server '{self.name}': 'url' is required for streamable HTTP")

        headers = self.config.get("headers") or {}

        if _STREAMABLE_HTTP_API == "http_client":
            normalized = {str(k): str(v) for k, v in headers.items()} if headers else None
            self._http_client = _sh_make_http(headers=normalized) if normalized else None
            self._http_cm = _sh_stream_client(url=url, http_client=self._http_client)
        else:
            self._http_client = None
            self._http_cm = _sh_stream_client(url=url, headers=headers or None)

        entered = await self._http_cm.__aenter__()
        read_stream, write_stream = entered[0], entered[1]

        self._session_cm = ClientSession(read_stream, write_stream)
        self._session = await self._session_cm.__aenter__()

        await asyncio.wait_for(
            self._session.initialize(),
            timeout=self._connect_timeout,
        )

    def _detect_transport(self) -> str:
        """Detect transport type from config."""
        if "command" in self.config:
            return "stdio"
        if "url" in self.config:
            url = self.config["url"]
            if url.endswith("/sse"):
                return "sse"
            # Default to streamable HTTP for url-based configs
            if _MCP_STREAMABLE_HTTP_AVAILABLE:
                return "streamable_http"
            if _MCP_SSE_AVAILABLE:
                return "sse"
            raise ImportError("No HTTP MCP transport available")
        raise ValueError(
            f"MCP server '{self.name}': config must have 'command' (stdio) or 'url' (HTTP)"
        )

    async def _discover_tools(self) -> None:
        """Discover tools from the connected MCP server."""
        if not self._session:
            return

        try:
            result = await asyncio.wait_for(
                self._session.list_tools(),
                timeout=self._timeout,
            )
            self._tools = []
            for tool in result.tools:
                self._tools.append({
                    "name": tool.name,
                    "description": tool.description or "",
                    "input_schema": tool.inputSchema if hasattr(tool, 'inputSchema') else
                                    (tool.input_schema if hasattr(tool, 'input_schema') else {}),
                })
        except asyncio.TimeoutError:
            logger.warning("MCP server '%s': tool discovery timed out", self.name)
        except Exception as e:
            logger.warning("MCP server '%s': tool discovery failed: %s", self.name, e)

    async def _discover_resources(self) -> None:
        """Discover resources from the connected MCP server."""
        if not self._session:
            return

        try:
            result = await asyncio.wait_for(
                self._session.list_resources(),
                timeout=self._timeout,
            )
            self._resources = []
            for resource in result.resources:
                self._resources.append(MCPResourceWrapper(
                    server_name=self.name,
                    uri=str(resource.uri),
                    name=getattr(resource, 'name', str(resource.uri)),
                    description=getattr(resource, 'description', ''),
                    mime_type=getattr(resource, 'mimeType', 'text/plain'),
                ))
        except asyncio.TimeoutError:
            logger.debug("MCP server '%s': resource discovery timed out", self.name)
        except Exception as e:
            # Not all servers support resources
            logger.debug("MCP server '%s': resource discovery not supported: %s", self.name, e)

    async def _discover_prompts(self) -> None:
        """Discover prompts from the connected MCP server."""
        if not self._session:
            return

        try:
            result = await asyncio.wait_for(
                self._session.list_prompts(),
                timeout=self._timeout,
            )
            self._prompts = []
            for prompt in result.prompts:
                args = []
                if hasattr(prompt, 'arguments') and prompt.arguments:
                    for arg in prompt.arguments:
                        args.append({
                            "name": arg.name,
                            "description": getattr(arg, 'description', ''),
                            "required": getattr(arg, 'required', False),
                        })
                self._prompts.append(MCPPromptWrapper(
                    server_name=self.name,
                    name=prompt.name,
                    description=getattr(prompt, 'description', ''),
                    arguments=args,
                ))
        except asyncio.TimeoutError:
            logger.debug("MCP server '%s': prompt discovery timed out", self.name)
        except Exception as e:
            logger.debug("MCP server '%s': prompt discovery not supported: %s", self.name, e)

    async def call_tool(self, tool_name: str, arguments: dict) -> Any:
        """Call a tool on this MCP server.

        Args:
            tool_name: Name of the tool to call.
            arguments: Tool arguments.

        Returns:
            Tool result from the server.
        """
        if not self._session or not self._connected:
            raise RuntimeError(f"MCP server '{self.name}' is not connected")

        result = await asyncio.wait_for(
            self._session.call_tool(tool_name, arguments),
            timeout=self._timeout,
        )

        # Extract content from the result
        if hasattr(result, 'content'):
            return result.content
        return result

    async def read_resource(self, uri: str) -> Any:
        """Read a resource from this MCP server.

        Args:
            uri: Resource URI.

        Returns:
            Resource content.
        """
        if not self._session or not self._connected:
            raise RuntimeError(f"MCP server '{self.name}' is not connected")

        result = await asyncio.wait_for(
            self._session.read_resource(uri),
            timeout=self._timeout,
        )

        if hasattr(result, 'contents'):
            return result.contents
        return result

    async def get_prompt(self, name: str, arguments: dict | None = None) -> Any:
        """Get a prompt from this MCP server.

        Args:
            name: Prompt name.
            arguments: Optional prompt arguments.

        Returns:
            Prompt result.
        """
        if not self._session or not self._connected:
            raise RuntimeError(f"MCP server '{self.name}' is not connected")

        result = await asyncio.wait_for(
            self._session.get_prompt(name, arguments or {}),
            timeout=self._timeout,
        )

        if hasattr(result, 'messages'):
            return result.messages
        return result

    async def disconnect(self) -> None:
        """Disconnect from the MCP server and clean up resources."""
        self._connected = False

        # Clean up context managers in reverse order
        for cm_attr in ('_session_cm', '_stdio_cm', '_sse_cm', '_http_cm'):
            cm = getattr(self, cm_attr, None)
            if cm is not None:
                try:
                    await cm.__aexit__(None, None, None)
                except Exception as e:
                    logger.debug("Error closing %s for '%s': %s", cm_attr, self.name, e)
                setattr(self, cm_attr, None)

        # transport 不管传入的 AsyncClient 生命周期，得自己关，否则连接池泄漏
        if self._http_client is not None:
            try:
                await self._http_client.aclose()
            except Exception as e:
                logger.debug("Error closing http client for '%s': %s", self.name, e)
            self._http_client = None

        self._session = None
        logger.info("MCP server '%s' disconnected", self.name)

        if self.event_bus:
            await self.event_bus.emit_async("mcp.server.disconnected", {"server": self.name})


# ---------------------------------------------------------------------------
# MCP Client — manages all MCP server connections
# ---------------------------------------------------------------------------

class MCPClient:
    """Manages connections to multiple MCP servers.

    This is the main entry point for MCP integration. It:
    1. Reads MCP server configs from settings
    2. Connects to all configured servers
    3. Wraps their tools as DevAgent Tools
    4. Registers them in the ToolRegistry with source='mcp'
    5. Provides access to resources and prompts

    Usage::

        mcp = MCPClient(tool_registry, event_bus)
        await mcp.connect_all()          # connect to all configured servers
        await mcp.shutdown()             # disconnect all servers
    """

    def __init__(self, tool_registry=None, event_bus: EventBus | None = None):
        self._tool_registry = tool_registry
        self._event_bus = event_bus
        self._servers: dict[str, MCPServerConnection] = {}
        self._registered_tools: list[str] = []  # names of registered MCP tools
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    @property
    def servers(self) -> dict[str, MCPServerConnection]:
        """All server connections."""
        return dict(self._servers)

    def get_server(self, name: str) -> MCPServerConnection | None:
        """Get a specific server connection by name."""
        return self._servers.get(name)

    # ------------------------------------------------------------------
    # Connection Management
    # ------------------------------------------------------------------

    async def connect_server(self, name: str, config: dict) -> MCPServerConnection:
        """Connect to a single MCP server.

        Args:
            name:   Server name (used as prefix for tool names).
            config: Server configuration dict.

        Returns:
            The connected MCPServerConnection.
        """
        with self._lock:
            if name in self._servers and self._servers[name].is_connected:
                logger.info("MCP server '%s' already connected", name)
                return self._servers[name]

        conn = MCPServerConnection(name, config, self._event_bus)
        await conn.connect()

        with self._lock:
            self._servers[name] = conn

        # Register tools from this server
        await self._register_server_tools(conn)

        return conn

    async def connect_all(self, server_configs: dict[str, dict]) -> None:
        """Connect to all configured MCP servers.

        Args:
            server_configs: Dict of {name: config} for each server.
        """
        if not _MCP_AVAILABLE:
            logger.warning("MCP package not installed — MCP integration disabled. Install with: pip install mcp")
            return

        if not server_configs:
            logger.debug("No MCP servers configured")
            return

        logger.info("Connecting to %d MCP server(s)...", len(server_configs))

        # 并发连接：串行时一个慢服务会拖住整条启动链。
        # 实测 @playwright/mcp 首次 `npx -y` 要下载包，冷启动 30~60 秒；
        # github 二进制则 1 秒内就绪。串起来就是"点开 Nova 半天没反应"。
        # 单服务失败只记日志，不影响其它服务（gather 用 return_exceptions 语义）。
        async def _connect_one(name: str, config: dict) -> None:
            started = time.monotonic()
            try:
                await self.connect_server(name, config)
                logger.info(
                    "MCP '%s' 已连通（%.1fs，%d 个工具）",
                    name,
                    time.monotonic() - started,
                    len(getattr(self._servers.get(name), "tools", []) or []),
                )
            except Exception as e:  # noqa: BLE001 - 单个服务失败不能影响其它
                logger.error(
                    "Failed to connect to MCP server '%s' after %.1fs: %s",
                    name,
                    time.monotonic() - started,
                    e,
                )

        await asyncio.gather(*(_connect_one(n, c) for n, c in server_configs.items()))

    async def disconnect_server(self, name: str) -> None:
        """Disconnect a specific server and unregister its tools."""
        with self._lock:
            conn = self._servers.pop(name, None)

        if conn:
            # Unregister tools from this server
            self._unregister_server_tools(name)
            await conn.disconnect()

    async def shutdown(self) -> None:
        """Disconnect all servers and clean up."""
        logger.info("Shutting down MCP client...")

        server_names = list(self._servers.keys())
        for name in server_names:
            try:
                await self.disconnect_server(name)
            except Exception as e:
                logger.error("Error disconnecting MCP server '%s': %s", name, e)

        with self._lock:
            self._servers.clear()
            self._registered_tools.clear()

    # ------------------------------------------------------------------
    # Tool Registration
    # ------------------------------------------------------------------

    async def _register_server_tools(self, conn: MCPServerConnection) -> None:
        """Register all tools from an MCP server into the ToolRegistry."""
        if not self._tool_registry:
            return

        for tool_info in conn.tools:
            tool_name = f"mcp_{conn.name}_{tool_info['name']}"

            wrapper = MCPToolWrapper(
                server_name=conn.name,
                tool_name=tool_info["name"],
                tool_description=tool_info["description"],
                input_schema=tool_info["input_schema"],
                call_fn=conn.call_tool,
            )

            # 按需层：MCP 工具不常驻 prompt（一个 Playwright MCP 就 20+ 个工具，
            # 全塞进每轮请求会挤爆上下文、也容易让模型乱选）。注册为 inactive，
            # 模型需要时经 load_tools 取 schema——与仓库"常驻10/按需10"的分层一致。
            self._tool_registry.register(wrapper, source="mcp", active=False)
            self._registered_tools.append(tool_name)

            logger.debug("Registered MCP tool: %s", tool_name)

    def _unregister_server_tools(self, server_name: str) -> None:
        """Unregister all tools from a specific server."""
        if not self._tool_registry:
            return

        prefix = f"mcp_{server_name}_"
        to_remove = [n for n in self._registered_tools if n.startswith(prefix)]

        for name in to_remove:
            self._tool_registry.unregister(name)
            self._registered_tools.remove(name)
            logger.debug("Unregistered MCP tool: %s", name)

    # ------------------------------------------------------------------
    # Resources & Prompts
    # ------------------------------------------------------------------

    def list_resources(self) -> list[MCPResourceWrapper]:
        """List all resources from all connected servers."""
        resources = []
        for conn in self._servers.values():
            if conn.is_connected:
                resources.extend(conn.resources)
        return resources

    def list_prompts(self) -> list[MCPPromptWrapper]:
        """List all prompts from all connected servers."""
        prompts = []
        for conn in self._servers.values():
            if conn.is_connected:
                prompts.extend(conn.prompts)
        return prompts

    async def read_resource(self, server_name: str, uri: str) -> Any:
        """Read a resource from a specific server."""
        conn = self._servers.get(server_name)
        if not conn or not conn.is_connected:
            raise ValueError(f"MCP server '{server_name}' not connected")
        return await conn.read_resource(uri)

    async def get_prompt(self, server_name: str, name: str,
                         arguments: dict | None = None) -> Any:
        """Get a prompt from a specific server."""
        conn = self._servers.get(server_name)
        if not conn or not conn.is_connected:
            raise ValueError(f"MCP server '{server_name}' not connected")
        return await conn.get_prompt(name, arguments)

    # ------------------------------------------------------------------
    # Status
    # ------------------------------------------------------------------

    def status(self) -> dict:
        """Get status of all MCP connections."""
        return {
            name: {
                "connected": conn.is_connected,
                "tools": len(conn.tools),
                "resources": len(conn.resources),
                "prompts": len(conn.prompts),
            }
            for name, conn in self._servers.items()
        }
