"""Tool registry - discovers, loads, and executes tools.

Supports tools from multiple sources:
  - builtin: Built-in DevAgent tools (file, shell, git, web)
  - mcp: Tools from MCP servers
  - plugin: Tools from plugins
"""
from __future__ import annotations

import logging
from enum import Enum
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.core.event_bus import EventBus

logger = logging.getLogger(__name__)


class ToolSource(str, Enum):
    """Source of a registered tool."""
    BUILTIN = "builtin"
    MCP = "mcp"
    PLUGIN = "plugin"


class ToolEntry:
    """Metadata for a registered tool."""

    __slots__ = ("tool", "source", "metadata", "active")

    def __init__(
        self,
        tool: Tool,
        source: str = "builtin",
        metadata: dict | None = None,
        active: bool = True,
    ):
        self.tool = tool
        self.source = source
        self.metadata = metadata or {}
        # 未激活的工具不进 API tools 字段（不占 schema token），
        # 但仍在注册表里可执行——模型用 load_tools 加载后才会看到它的 schema。
        self.active = active


class ToolRegistry:
    """Central registry for all tools.

    Tools are registered via register() and can be looked up by name.
    Tools can come from builtin modules, MCP servers, or plugins.
    The to_openai_schema() method exports all tools as OpenAI function
    calling schemas with complete parameter definitions.
    """

    def __init__(self, event_bus: EventBus):
        self._entries: dict[str, ToolEntry] = {}
        self._event_bus = event_bus

    def register(
        self,
        tool: Tool,
        source: str = "builtin",
        metadata: dict | None = None,
        active: bool = True,
    ) -> None:
        """Register a tool.

        Args:
            tool:     The Tool instance to register.
            source:   Where this tool comes from ('builtin', 'mcp', 'plugin').
            metadata: Optional metadata about the tool.
            active:   False = 注册但不进 API tools 字段。模型需先 load_tools
                      才能看到它的参数 schema（省 schema token、减少选择歧义）。
        """
        entry = ToolEntry(tool=tool, source=source, metadata=metadata or {}, active=active)
        name = tool.name()

        if name in self._entries:
            existing = self._entries[name]
            logger.warning(
                "Tool '%s' already registered (source=%s), overwriting with source=%s",
                name, existing.source, source,
            )

        self._entries[name] = entry
        logger.debug("Registered tool: %s (source=%s)", name, source)

    def unregister(self, name: str) -> None:
        """Unregister a tool."""
        self._entries.pop(name, None)

    def get(self, name: str) -> Tool | None:
        """Get a tool by name."""
        entry = self._entries.get(name)
        return entry.tool if entry else None

    def get_entry(self, name: str) -> ToolEntry | None:
        """Get a tool entry (including metadata) by name."""
        return self._entries.get(name)

    def list_tools(self) -> list[Tool]:
        """List all registered tools."""
        return [entry.tool for entry in self._entries.values()]

    def list_entries(self) -> list[ToolEntry]:
        """List all tool entries with metadata."""
        return list(self._entries.values())

    def list_active(self) -> list[Tool]:
        """Tools whose schema is currently sent to the model."""
        return [e.tool for e in self._entries.values() if e.active]

    def list_inactive(self) -> list[Tool]:
        """Registered-but-not-loaded tools (name + one-line desc only)."""
        return [e.tool for e in self._entries.values() if not e.active]

    def activate(self, names: list[str]) -> tuple[list[str], list[str]]:
        """Turn tools on so their schema ships with the next model request.

        Returns (activated, unknown). 名字写成 '*' 表示全部激活。
        """
        if any(n.strip() == "*" for n in names or []):
            names = [n for n, e in self._entries.items() if not e.active]
        activated: list[str] = []
        unknown: list[str] = []
        for raw in names or []:
            name = str(raw).strip()
            if not name or name == "*":
                continue
            entry = self._entries.get(name)
            if not entry:
                unknown.append(name)
                continue
            if not entry.active:
                entry.active = True
                activated.append(name)
            else:
                activated.append(name)  # 已激活也算成功，避免模型来回重试
        if activated:
            logger.info("Activated tools: %s", ", ".join(activated))
        return activated, unknown

    def deactivate(self, names: list[str]) -> None:
        """Turn tools off (their schema stops shipping)."""
        for raw in names or []:
            entry = self._entries.get(str(raw).strip())
            if entry:
                entry.active = False

    def list_by_source(self, source: str) -> list[Tool]:
        """List tools from a specific source.

        Args:
            source: Tool source ('builtin', 'mcp', 'plugin').

        Returns:
            List of tools from that source.
        """
        return [
            entry.tool
            for entry in self._entries.values()
            if entry.source == source
        ]

    def get_source(self, name: str) -> str | None:
        """Get the source of a tool by name.

        Args:
            name: Tool name.

        Returns:
            Source string or None if tool not found.
        """
        entry = self._entries.get(name)
        return entry.source if entry else None

    def sources_summary(self) -> dict[str, int]:
        """Get a summary of registered tools by source.

        Returns:
            Dict of {source: count}.
        """
        summary: dict[str, int] = {}
        for entry in self._entries.values():
            summary[entry.source] = summary.get(entry.source, 0) + 1
        return summary

    def to_openai_schema(self, active_only: bool = True) -> list[dict]:
        """Export tools as OpenAI function calling schemas.

        Each tool is exported with its complete parameter schema so
        the model can generate correct tool calls with proper arguments.

        Args:
            active_only: True（默认）只导出已激活的工具 —— 未激活的工具
                只留名字和一句话，等模型 load_tools 后再补全 schema。

        Returns:
            List of dicts in OpenAI function calling format:
            [{"type": "function", "function": {"name": ..., "description": ..., "parameters": ...}}]
        """
        schemas: list[dict] = []
        for entry in self._entries.values():
            if active_only and not entry.active:
                continue
            tool = entry.tool
            try:
                schema = tool.to_openai_schema()
                # Validate minimum structure
                func = schema.get("function", {})
                if not func.get("name"):
                    logger.warning("Tool schema missing name, skipping: %s", tool.name())
                    continue
                schemas.append(schema)
            except Exception as e:
                logger.error("Failed to build schema for tool %s: %s", tool.name(), e)
        return schemas

    async def execute(
        self, name: str, args: dict[str, Any], context: dict[str, Any] | None = None
    ) -> ToolResult:
        """Execute a tool by name.

        Args:
            name:    Tool name (must match a registered tool).
            args:    Arguments dict (parsed from model's tool call).
            context: Execution context (e.g. workspace path).

        Returns:
            ToolResult with content and error status.
        """
        entry = self._entries.get(name)
        if not entry:
            return ToolResult(content=f"Tool not found: {name}", is_error=True)

        # 未加载的工具：schema 没发给模型，它不可能填对参数。明确拒绝并给出
        # 出路，比让它带着瞎猜的参数执行一次更省一轮往返。
        if not entry.active:
            return ToolResult(
                content=(
                    f"工具 {name} 尚未加载，参数 schema 不在本次请求里。"
                    f"先调 load_tools(names=[\"{name}\"])，下一轮再调用它。"
                ),
                is_error=True,
            )

        tool = entry.tool

        await self._event_bus.emit_async(EventBus.TOOL_CALL, {
            "name": name,
            "args": args,
            "source": entry.source,
        })

        try:
            result = await tool.execute(args, context or {})
            await self._event_bus.emit_async(EventBus.TOOL_RESULT, {
                "name": name,
                "result": result.content,
                "is_error": result.is_error,
                "source": entry.source,
            })
            return result
        except Exception as e:
            logger.error("Tool %s execution failed: %s", name, e, exc_info=True)
            return ToolResult(content=f"Tool error: {e}", is_error=True)

    def clear(self) -> None:
        """Unregister all tools."""
        self._entries.clear()

    def clear_by_source(self, source: str) -> None:
        """Unregister all tools from a specific source.

        Args:
            source: Tool source to clear ('builtin', 'mcp', 'plugin').
        """
        to_remove = [
            name for name, entry in self._entries.items()
            if entry.source == source
        ]
        for name in to_remove:
            del self._entries[name]
        logger.debug("Cleared %d tools from source '%s'", len(to_remove), source)
