"""DelegateTaskTool — let the model delegate tasks to sub-agents.

This tool allows the main agent to spawn sub-agents for parallel or
independent task execution. Sub-agents have their own conversation context,
can use a subset of tools, and can optionally use a different (cheaper) model.

Parameters:
  - goal (str, required): The task description for the sub-agent
  - context (str, optional): Additional context for the sub-agent
  - model (str, optional): Model to use for the sub-agent
  - toolsets (list[str], optional): List of tool names the sub-agent can use
  - parallel (bool, optional): If multiple goals, run in parallel (default True)
  - timeout (int, optional): Timeout in seconds (default 300)

The tool returns an aggregated summary of all sub-agent results.
"""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.core.sub_agent import SubAgentManager, DelegationRequest

logger = logging.getLogger(__name__)


class DelegateTaskTool(Tool):
    """Delegate tasks to sub-agents with isolated context and toolsets.

    The model can delegate one or multiple tasks to sub-agents. Each sub-agent
    runs independently with its own conversation and returns a summary result.
    """

    def __init__(self, sub_agent_manager: SubAgentManager | None = None):
        self._manager = sub_agent_manager

    def set_manager(self, manager: SubAgentManager) -> None:
        """Set the sub-agent manager (called during initialization)."""
        self._manager = manager

    def name(self) -> str:
        return "delegate_task"

    def description(self) -> str:
        return (
            "Delegate a task to a sub-agent that will work independently with its own "
            "context and tools. Use this for parallel work, isolated analysis, or when "
            "a simpler/cheaper model can handle a subtask. The sub-agent will return a "
            "summary of its work. You can delegate multiple tasks at once for parallel execution."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "goal": {
                    "type": "string",
                    "description": "The task description for the sub-agent. Be specific about what you want done.",
                },
                "context": {
                    "type": "string",
                    "description": "Additional context the sub-agent needs (file paths, relevant info, constraints).",
                },
                "model": {
                    "type": "string",
                    "description": "Model to use for the sub-agent (e.g. 'gpt-4o-mini' for simple tasks). Omit to use the current model.",
                },
                "toolsets": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "List of tool names the sub-agent can use. Omit to inherit all available tools. Common toolsets: read_file, write_file, shell, git, web_search.",
                },
                "timeout": {
                    "type": "integer",
                    "description": "Maximum execution time in seconds. Default: 300 (5 minutes).",
                    "default": 300,
                },
                "max_iterations": {
                    "type": "integer",
                    "description": "Maximum model call iterations. Default: 30.",
                    "default": 30,
                },
            },
            "required": ["goal"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        """Execute the delegation."""
        if not self._manager:
            return ToolResult(
                content="Error: Sub-agent system not initialized.",
                is_error=True,
            )

        if not self._manager.can_delegate:
            return ToolResult(
                content="Error: Maximum sub-agent nesting depth reached. Cannot delegate further.",
                is_error=True,
            )

        goal = args.get("goal", "")
        if not goal:
            return ToolResult(content="Error: 'goal' parameter is required.", is_error=True)

        ctx = args.get("context", "")
        model = args.get("model")
        toolsets = args.get("toolsets")
        timeout = args.get("timeout", 300)
        max_iterations = args.get("max_iterations", 30)

        try:
            result = await self._manager.delegate(
                goal=goal,
                context=ctx,
                model=model,
                toolsets=toolsets,
                timeout=float(timeout),
                max_iterations=int(max_iterations),
            )

            # Format result
            parts = []
            status = "✓ Success" if result.success else "✗ Failed"
            parts.append(f"## Sub-Agent Result [{status}]")
            parts.append(f"**Task:** {result.goal}")
            parts.append(f"**Model:** {result.model}")
            parts.append(f"**Iterations:** {result.iterations} | **Time:** {result.elapsed_seconds:.1f}s")
            parts.append(f"**Tokens:** {result.input_tokens:,}↓ / {result.output_tokens:,}↑")
            if result.error:
                parts.append(f"**Error:** {result.error}")
            parts.append(f"\n### Summary\n{result.summary}")

            return ToolResult(content="\n".join(parts))

        except RuntimeError as e:
            return ToolResult(content=f"Delegation error: {e}", is_error=True)
        except Exception as e:
            logger.error("DelegateTaskTool failed: %s", e, exc_info=True)
            return ToolResult(content=f"Delegation failed: {e}", is_error=True)


class DelegateBatchTool(Tool):
    """Delegate multiple tasks to sub-agents in parallel or serially.

    Use this when you have multiple independent tasks that can be worked on
    simultaneously, significantly reducing total time.
    """

    def __init__(self, sub_agent_manager: SubAgentManager | None = None):
        self._manager = sub_agent_manager

    def set_manager(self, manager: SubAgentManager) -> None:
        """Set the sub-agent manager (called during initialization)."""
        self._manager = manager

    def name(self) -> str:
        return "delegate_batch"

    def description(self) -> str:
        return (
            "Delegate multiple tasks to sub-agents simultaneously. Each task runs "
            "independently and results are aggregated. Use this for parallel work "
            "like analyzing multiple files, running multiple tests, or any set of "
            "independent tasks that benefit from parallel execution."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "tasks": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "goal": {
                                "type": "string",
                                "description": "Task description",
                            },
                            "context": {
                                "type": "string",
                                "description": "Additional context",
                            },
                            "model": {
                                "type": "string",
                                "description": "Model override",
                            },
                            "toolsets": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": "Allowed tools",
                            },
                        },
                        "required": ["goal"],
                    },
                    "description": "List of tasks to delegate. Each task runs in its own sub-agent.",
                },
                "parallel": {
                    "type": "boolean",
                    "description": "Run tasks in parallel (default true). Set false for serial execution.",
                    "default": True,
                },
                "timeout": {
                    "type": "integer",
                    "description": "Per-task timeout in seconds (default 300).",
                    "default": 300,
                },
                "max_iterations": {
                    "type": "integer",
                    "description": "Per-task max iterations (default 30).",
                    "default": 30,
                },
            },
            "required": ["tasks"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        """Execute batch delegation."""
        if not self._manager:
            return ToolResult(
                content="Error: Sub-agent system not initialized.",
                is_error=True,
            )

        if not self._manager.can_delegate:
            return ToolResult(
                content="Error: Maximum sub-agent nesting depth reached.",
                is_error=True,
            )

        tasks_data = args.get("tasks", [])
        if not tasks_data:
            return ToolResult(content="Error: 'tasks' parameter is required and must be non-empty.", is_error=True)

        parallel = args.get("parallel", True)
        timeout = args.get("timeout", 300)
        max_iterations = args.get("max_iterations", 30)

        # Build requests
        requests = []
        for task in tasks_data:
            goal = task.get("goal", "")
            if not goal:
                continue
            requests.append(DelegationRequest(
                goal=goal,
                context=task.get("context", ""),
                model=task.get("model"),
                toolsets=task.get("toolsets"),
                timeout=float(timeout),
                max_iterations=int(max_iterations),
            ))

        if not requests:
            return ToolResult(content="Error: No valid tasks found.", is_error=True)

        try:
            results = await self._manager.delegate_batch(requests, parallel=parallel)
            summary = self._manager.aggregate_results(results)
            return ToolResult(content=summary)

        except Exception as e:
            logger.error("DelegateBatchTool failed: %s", e, exc_info=True)
            return ToolResult(content=f"Batch delegation failed: {e}", is_error=True)
