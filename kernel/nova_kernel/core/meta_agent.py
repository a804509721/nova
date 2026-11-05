"""Meta-Agent — the self-bootstrapping engine.

This module gives DevAgent the ability to:
  1. Analyze gaps in its toolset (what it needs but doesn't have)
  2. Generate new tools from natural language descriptions
  3. Register and hot-load generated tools into the runtime
  4. Self-improve existing tools based on usage patterns

Inspired by Jarvis's meta-agent self-bootstrapping concept.
The meta-agent is the "soul" that lets DevAgent evolve itself.
"""
from __future__ import annotations

import ast
import logging
import os
import textwrap
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nova_kernel.core.interfaces import (
    Message, Role, Tool, ToolResult, Provider, AgentConfig,
)
from nova_kernel.core.tool_registry import ToolRegistry, ToolSource
from nova_kernel.core.event_bus import EventBus

logger = logging.getLogger(__name__)

# Where generated tools are saved
_GENERATED_TOOLS_DIR = "~/.nova/generated_tools"

# System prompt for tool generation
_TOOL_GEN_PROMPT = """You are a tool code generator for DevAgent — an AI coding assistant.

## DevAgent Architecture (you MUST follow this)

### Project Structure
```
nova_kernel/
├── core/
│   ├── interfaces.py       # Tool, ToolResult, Provider, Message, Role, AgentConfig
│   ├── tool_registry.py    # ToolRegistry — central tool registration
│   ├── event_bus.py        # EventBus — pub/sub events
│   ├── memory.py           # MemoryManager — three-layer memory
│   ├── agent_loop.py       # AgentRunLoop — core execution loop
│   └── ...
├── tools/
│   ├── file_tools.py       # read_file, write_file, patch, search_files
│   ├── shell_tool.py       # terminal, background processes
│   ├── git_tool.py         # git operations
│   ├── web_tools.py        # web_search, web_extract
│   └── ...
```

### Tool Interface (from interfaces.py)
```python
class Tool(ABC):
    @abstractmethod
    def name(self) -> str: ...           # snake_case tool name
    @abstractmethod
    def description(self) -> str: ...    # one-line description
    @abstractmethod
    def parameters_schema(self) -> dict: # JSON Schema
    @abstractmethod
    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult: ...
    def needs_approval(self) -> bool: return False  # override for dangerous ops
```

### ToolResult (from interfaces.py)
```python
@dataclass
class ToolResult:
    content: str = ""      # result text
    is_error: bool = False  # True if execution failed
```

### Context dict
The `context` parameter in execute() contains:
- `workspace`: str — current working directory

### Registration
Tools are registered via ToolRegistry.register(tool, source="meta_agent")
Tools are called by the agent loop based on OpenAI function calling format.

### Existing Tools (do NOT duplicate)
file read/write/patch/search, shell terminal, git commit/diff/branch, web search/extract, sub-agent delegation

## Requirements:
1. Extend Tool (from nova_kernel.core.interfaces)
2. Implement ALL abstract methods
3. Use ONLY Python stdlib — no external dependencies
4. Include proper error handling with ToolResult(content=..., is_error=True)
5. Use snake_case for tool name
6. Keep focused and minimal
7. Set needs_approval() = True if the tool modifies files or runs commands

## Output:
ONLY the Python code, no markdown fences, no explanations."""


@dataclass
class GeneratedToolMeta:
    """Metadata for a generated tool."""
    name: str
    description: str
    source_file: str
    created_at: float = 0.0
    usage_count: int = 0
    last_error: str = ""

    def __post_init__(self):
        if not self.created_at:
            self.created_at = time.time()


class MetaAgent:
    """The self-bootstrapping engine.

    Can create, register, and improve tools at runtime.
    This is what gives DevAgent its "soul" — the ability to evolve.
    """

    def __init__(
        self,
        provider: Provider,
        tools: ToolRegistry,
        event_bus: EventBus,
    ):
        self.provider = provider
        self.tools = tools
        self.event_bus = event_bus
        self._generated_tools: dict[str, GeneratedToolMeta] = {}
        self._tools_dir = Path(os.path.expanduser(_GENERATED_TOOLS_DIR))
        self._tools_dir.mkdir(parents=True, exist_ok=True)

    async def create_tool(
        self,
        description: str,
        tool_name: str | None = None,
    ) -> Tool | None:
        """Generate a new tool from natural language description.

        Args:
            description: What the tool should do.
            tool_name: Optional explicit name for the tool.

        Returns:
            The generated Tool instance, or None if generation failed.
        """
        prompt = _TOOL_GEN_PROMPT + f"\n\n## Tool to create:\n{description}"
        if tool_name:
            prompt += f"\n\nThe tool MUST be named: `{tool_name}`"

        try:
            # Generate code using LLM
            config = AgentConfig(model="", max_tokens=4096, temperature=0.2)
            response = await self.provider.chat(
                messages=[Message(role=Role.USER, content=prompt)],
                config=config,
            )

            code = (response.content or "").strip()

            # Strip markdown fences if present
            if code.startswith("```"):
                lines = code.split("\n")
                lines = lines[1:]  # Remove opening fence
                if lines and lines[-1].strip() == "```":
                    lines = lines[:-1]
                code = "\n".join(lines)

            # Validate syntax
            try:
                ast.parse(code)
            except SyntaxError as e:
                logger.error("Generated tool has syntax errors: %s", e)
                return None

            # Find the Tool subclass in the generated code
            tool_class = self._extract_tool_class(code)
            if not tool_class:
                logger.error("Generated code does not contain a Tool subclass")
                return None

            # Save to disk
            tool_instance = tool_class()
            fname = f"{tool_instance.name()}.py"
            fpath = self._tools_dir / fname
            fpath.write_text(code, encoding="utf-8")

            # Register
            self.tools.register(tool_instance, source="meta_agent", metadata={
                "generated": True,
                "description": description,
                "source_file": str(fpath),
            })

            self._generated_tools[tool_instance.name()] = GeneratedToolMeta(
                name=tool_instance.name(),
                description=tool_instance.description(),
                source_file=str(fpath),
            )

            logger.info("Meta-agent created tool: %s -> %s", tool_instance.name(), fpath)

            await self.event_bus.emit_async("meta_agent.tool_created", {
                "name": tool_instance.name(),
                "description": tool_instance.description(),
                "source_file": str(fpath),
            })

            return tool_instance

        except Exception as e:
            logger.error("Meta-agent tool creation failed: %s", e, exc_info=True)
            return None

    def _extract_tool_class(self, code: str) -> type | None:
        """Extract the first Tool subclass from generated code."""
        namespace: dict[str, Any] = {}
        try:
            exec(code, namespace)  # noqa: S102
        except Exception as e:
            logger.error("Failed to exec generated tool code: %s", e)
            return None

        for obj in namespace.values():
            if (
                isinstance(obj, type)
                and issubclass(obj, Tool)
                and obj is not Tool
            ):
                return obj
        return None

    def list_generated_tools(self) -> list[dict[str, Any]]:
        """List all meta-agent generated tools."""
        return [
            {
                "name": meta.name,
                "description": meta.description,
                "source_file": meta.source_file,
                "usage_count": meta.usage_count,
                "created_at": meta.created_at,
            }
            for meta in self._generated_tools.values()
        ]

    async def improve_tool(self, tool_name: str, feedback: str) -> Tool | None:
        """Improve an existing tool based on feedback.

        Args:
            tool_name: Name of the tool to improve.
            feedback: What went wrong or what could be better.

        Returns:
            The improved Tool instance, or None if improvement failed.
        """
        existing = self.tools.get(tool_name)
        if not existing:
            logger.warning("Cannot improve unknown tool: %s", tool_name)
            return None

        # Get current tool code
        meta = self._generated_tools.get(tool_name)
        if meta and meta.source_file:
            try:
                current_code = Path(meta.source_file).read_text(encoding="utf-8")
            except Exception:
                current_code = f"# Tool: {existing.name()}\n# Description: {existing.description()}\n# (source not available)"
        else:
            current_code = f"# Built-in tool: {existing.name()}\n# Description: {existing.description()}\n# Cannot modify built-in tools directly — create an enhanced version instead."

        prompt = _TOOL_GEN_PROMPT + f"""

## Task: Improve existing tool

### Current tool code:
```python
{current_code}
```

### Feedback / improvement request:
{feedback}

Generate the improved version. Keep the same tool name.
"""

        # Unregister old version
        self.tools.unregister(tool_name)

        # Generate improved version
        return await self.create_tool(
            description=f"Improved version of {tool_name}: {feedback}",
            tool_name=tool_name,
        )

    async def analyze_gaps(self, user_task: str) -> list[str]:
        """Analyze what tools might be missing for a given task.

        Args:
            user_task: Description of what the user wants to accomplish.

        Returns:
            List of suggested tool descriptions that would help.
        """
        available = ", ".join(t.name() for t in self.tools.list_tools())

        prompt = f"""You are analyzing a coding assistant's capabilities.

Available tools: {available}

User wants to: {user_task}

List 1-3 specific tools that would help but are NOT available.
For each, give a one-line description of what it should do.
Output as a JSON array of strings, e.g.:
["tool_name: description", ...]

If existing tools are sufficient, output an empty array: []"""

        try:
            config = AgentConfig(model="", max_tokens=512, temperature=0.3)
            response = await self.provider.chat(
                messages=[Message(role=Role.USER, content=prompt)],
                config=config,
            )
            import json
            text = (response.content or "").strip()
            # Strip markdown fences
            if text.startswith("```"):
                text = text.split("\n", 1)[-1].rsplit("```", 1)[0]
            suggestions = json.loads(text)
            return suggestions if isinstance(suggestions, list) else []
        except Exception as e:
            logger.warning("Gap analysis failed: %s", e)
            return []
