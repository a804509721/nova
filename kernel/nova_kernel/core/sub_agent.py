"""Sub-Agent System — delegate tasks to isolated child agent instances.
from nova_kernel.core.task_decomposer import analyze_task, assess_result, DecompositionResult

Inspired by Hermes Agent's delegate_tool.py and DeepSeek-TUI's sub-agent design.

Features:
  - SubAgentManager: manages lifecycle of all sub-agents
  - SubAgent: independent agent instance with own session and toolset
  - Serial and parallel execution of multiple sub-agents
  - Different models per sub-agent (e.g. cheap model for simple tasks)
  - Result aggregation back to parent
  - Nested sub-agents (max depth 3)
  - Toolset isolation (sub-agent can have only a subset of tools)
  - Timeout and resource limits

Usage:
    manager = SubAgentManager(provider, tools, event_bus, memory, config)
    result = await manager.delegate(
        goal="Read all Python files and find TODO comments",
        context="Focus on the nova_kernel/ directory",
        model="gpt-4o-mini",
        toolsets=["file", "shell"],
    )
"""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

from nova_kernel.core.interfaces import (
    Message, Role, ToolCall, ToolResult, AgentConfig, Provider, Tool,
)
from nova_kernel.core.tool_registry import ToolRegistry
from nova_kernel.core.event_bus import EventBus
from nova_kernel.core.memory import MemoryManager
from nova_kernel.core.prompt_builder import PromptBuilder

logger = logging.getLogger(__name__)

# Maximum nesting depth: parent(0) -> child(1) -> grandchild(2) -> great-grandchild(3)
MAX_DEPTH = 3

# Default limits
_DEFAULT_MAX_CONCURRENT = 3
_DEFAULT_TIMEOUT_SECONDS = 300  # 5 minutes per sub-agent
_DEFAULT_MAX_ITERATIONS = 30

# Toolsets that children must never have access to
BLOCKED_TOOLS = frozenset([
    "delegate_task",  # prevent recursive delegation via tool name
    "memory_write",   # no writes to shared memory
])


@dataclass
class SubAgentResult:
    """Result from a single sub-agent execution."""
    agent_id: str
    goal: str
    success: bool
    summary: str
    messages: list[Message] = field(default_factory=list)
    iterations: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    elapsed_seconds: float = 0.0
    error: str | None = None
    model: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "agent_id": self.agent_id,
            "goal": self.goal,
            "success": self.success,
            "summary": self.summary,
            "iterations": self.iterations,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "elapsed_seconds": self.elapsed_seconds,
            "error": self.error,
            "model": self.model,
        }


@dataclass
class DelegationRequest:
    """A request to delegate a task to a sub-agent."""
    goal: str
    context: str = ""
    model: str | None = None
    toolsets: list[str] | None = None  # None = inherit all from parent
    timeout: float = _DEFAULT_TIMEOUT_SECONDS
    max_iterations: int = _DEFAULT_MAX_ITERATIONS


class SubAgent:
    """An isolated agent instance with its own conversation and toolset.

    Each SubAgent gets:
      - A fresh conversation (no parent history)
      - Its own agent_id (for tracking)
      - A restricted toolset (configurable)
      - A focused system prompt built from the delegated goal + context
      - Optional model override
    """

    def __init__(
        self,
        agent_id: str,
        provider: Provider,
        tools: ToolRegistry,
        event_bus: EventBus,
        config: AgentConfig,
        parent_depth: int = 0,
        model_override: str | None = None,
        tool_filter: list[str] | None = None,
    ):
        self.agent_id = agent_id
        self.provider = provider
        self.event_bus = event_bus
        self.parent_depth = parent_depth
        self.model_override = model_override
        self.messages: list[Message] = []
        self.iteration = 0

        # Build filtered tool registry
        self.tools = self._filter_tools(tools, tool_filter)

        # Config with optional model override
        self.config = AgentConfig(
            model=model_override or config.model,
            max_iterations=config.max_iterations,
            max_tokens=config.max_tokens,
            temperature=config.temperature,
            auto_approve=True,  # Sub-agents auto-approve
            workspace=config.workspace,
            system_prompt="",  # Will be built per-task
        )

        self.prompt_builder = PromptBuilder(MemoryManager(config.workspace), self.config)

    def _filter_tools(
        self, parent_tools: ToolRegistry, tool_filter: list[str] | None
    ) -> ToolRegistry:
        """Create a new ToolRegistry with only the allowed tools."""
        filtered = ToolRegistry(self.event_bus)

        if tool_filter is None:
            # Inherit all tools from parent
            for entry in parent_tools.list_entries():
                if entry.tool.name() not in BLOCKED_TOOLS:
                    filtered.register(entry.tool, entry.source, entry.metadata)
        else:
            # Only include tools whose names are in the filter
            filter_set = set(tool_filter)
            for entry in parent_tools.list_entries():
                if entry.tool.name() in filter_set and entry.tool.name() not in BLOCKED_TOOLS:
                    filtered.register(entry.tool, entry.source, entry.metadata)

        return filtered

    def _build_system_prompt(self, goal: str, context: str = "", workspace: str = "") -> str:
        """Build a focused system prompt for this sub-agent."""
        parts = [
            "You are a focused subagent working on a specific delegated task.",
            "",
            f"YOUR TASK:\n{goal}",
        ]
        if context and context.strip():
            parts.append(f"\nCONTEXT:\n{context}")
        if workspace:
            parts.append(
                f"\nWORKSPACE PATH:\n{workspace}\n"
                "Use this exact path for local repository/workdir operations."
            )
        depth_info = f"(depth={self.parent_depth}/{MAX_DEPTH})"
        parts.append(
            f"\nComplete this task using the tools available to you {depth_info}. "
            "When finished, provide a clear, concise summary of:\n"
            "- What you did\n"
            "- What you found or accomplished\n"
            "- Any files you created or modified\n"
            "- Any issues encountered\n\n"
            "Be thorough but concise — your response is returned to the "
            "parent agent as a summary."
        )
        return "\n".join(parts)

    async def run(
        self,
        goal: str,
        context: str = "",
        timeout: float = _DEFAULT_TIMEOUT_SECONDS,
        max_iterations: int = _DEFAULT_MAX_ITERATIONS,
    ) -> SubAgentResult:
        """Execute the sub-agent task and return the result.

        Args:
            goal: The task description.
            context: Additional context for the task.
            timeout: Maximum execution time in seconds.
            max_iterations: Maximum model call iterations.

        Returns:
            SubAgentResult with the outcome.
        """
        start_time = time.time()
        self.config.max_iterations = max_iterations
        self.config.system_prompt = self._build_system_prompt(
            goal, context, self.config.workspace
        )

        result = SubAgentResult(
            agent_id=self.agent_id,
            goal=goal,
            success=False,
            summary="",
            model=self.config.model,
        )

        try:
            # Run with timeout
            result = await asyncio.wait_for(
                self._execute(goal, context, result),
                timeout=timeout,
            )
        except asyncio.TimeoutError:
            result.error = f"Sub-agent timed out after {timeout}s"
            result.summary = f"[Timeout] {result.error}"
            logger.warning("Sub-agent %s timed out after %.1fs", self.agent_id, timeout)
        except Exception as e:
            result.error = str(e)
            result.summary = f"[Error] {e}"
            logger.error("Sub-agent %s failed: %s", self.agent_id, e, exc_info=True)
        finally:
            result.elapsed_seconds = time.time() - start_time

        return result

    async def _execute(
        self, goal: str, context: str, result: SubAgentResult
    ) -> SubAgentResult:
        """Core execution loop — mirrors AgentRunLoop but isolated."""
        self.messages.append(Message(role=Role.USER, content=goal))
        full_messages = self.prompt_builder.build(self.messages, self.tools.list_tools())

        # Emit start event
        await self.event_bus.emit_async("subagent.start", {
            "agent_id": self.agent_id,
            "goal": goal,
            "model": self.config.model,
        })

        while self.iteration < self.config.max_iterations:
            self.iteration += 1
            tool_schemas = self.tools.to_openai_schema()

            response_text = ""
            tool_calls: list[ToolCall] = []
            chunk_usage: dict[str, Any] = {}

            try:
                async for chunk in self.provider.stream(full_messages, tool_schemas, self.config):
                    if chunk.delta:
                        response_text += chunk.delta
                    if chunk.tool_calls:
                        tool_calls.extend(chunk.tool_calls)
                    if chunk.usage:
                        chunk_usage = chunk.usage
            except Exception as e:
                result.error = f"Provider error: {e}"
                result.summary = f"[Provider Error] {e}"
                break

            # Track usage
            if chunk_usage:
                result.input_tokens += chunk_usage.get("input_tokens", chunk_usage.get("prompt_tokens", 0))
                result.output_tokens += chunk_usage.get("output_tokens", chunk_usage.get("completion_tokens", 0))

            # Build assistant message
            assistant_msg = Message(
                role=Role.ASSISTANT,
                content=response_text,
                tool_calls=tool_calls,
            )
            self.messages.append(assistant_msg)
            full_messages.append(assistant_msg)

            # Emit progress
            await self.event_bus.emit_async("subagent.progress", {
                "agent_id": self.agent_id,
                "iteration": self.iteration,
                "text_preview": response_text[:200] if response_text else "",
                "tool_calls": len(tool_calls),
            })

            # If no tool calls, we have the final response
            if not tool_calls:
                result.success = True
                result.summary = response_text
                break

            # Execute tools
            for tc in tool_calls:
                tool = self.tools.get(tc.name)
                if not tool:
                    self.messages.append(Message(
                        role=Role.TOOL,
                        content=f"Tool not found: {tc.name}",
                        tool_call_id=tc.id,
                        name=tc.name,
                    ))
                    continue

                try:
                    tool_result = await tool.execute(
                        tc.arguments, {"workspace": self.config.workspace}
                    )
                except Exception as e:
                    tool_result = ToolResult(content=f"Tool error: {e}", is_error=True)

                self.messages.append(Message(
                    role=Role.TOOL,
                    content=tool_result.content,
                    tool_call_id=tc.id,
                    name=tc.name,
                ))

            # Rebuild messages for next iteration
            full_messages = self.prompt_builder.build(self.messages, self.tools.list_tools())
        else:
            # Max iterations reached
            if not result.summary:
                result.success = True
                result.summary = response_text or "[Max iterations reached without final response]"

        result.iterations = self.iteration
        result.messages = self.messages

        # Emit done event
        await self.event_bus.emit_async("subagent.done", {
            "agent_id": self.agent_id,
            "success": result.success,
            "iterations": result.iterations,
            "elapsed": result.elapsed_seconds,
        })

        return result


class SubAgentManager:
    """Manages the lifecycle of sub-agents.

    Responsibilities:
      - Create and configure SubAgent instances
      - Enforce depth limits (max nesting depth)
      - Enforce concurrency limits
      - Execute tasks serially or in parallel
      - Aggregate results from multiple sub-agents
      - Track all active sub-agents for status reporting

    Usage:
        manager = SubAgentManager(provider, tools, event_bus, memory, config)

        # Single task
        result = await manager.delegate(goal="...", context="...")

        # Multiple tasks in parallel
        results = await manager.delegate_batch([
            DelegationRequest(goal="Task 1"),
            DelegationRequest(goal="Task 2"),
        ])
    """

    def __init__(
        self,
        provider: Provider,
        tools: ToolRegistry,
        event_bus: EventBus,
        memory: MemoryManager,
        config: AgentConfig,
        depth: int = 0,
        max_concurrent: int = _DEFAULT_MAX_CONCURRENT,
    ):
        self.provider = provider
        self.tools = tools
        self.event_bus = event_bus
        self.memory = memory
        self.config = config
        self.depth = depth
        self.max_concurrent = max_concurrent

        # Active sub-agents
        self._active: dict[str, SubAgent] = {}
        self._results: list[SubAgentResult] = []
        self._agent_counter = 0

    @property
    def can_delegate(self) -> bool:
        """Check if we can create more sub-agents at the current depth."""
        return self.depth < MAX_DEPTH

    def _next_agent_id(self) -> str:
        """Generate a unique agent ID."""
        self._agent_counter += 1
        return f"sub-{self.depth}-{self._agent_counter}-{uuid.uuid4().hex[:6]}"

    def create_sub_agent(
        self,
        model: str | None = None,
        tool_filter: list[str] | None = None,
    ) -> SubAgent:
        """Create a new SubAgent with the given configuration.

        Args:
            model: Optional model override for the sub-agent.
            tool_filter: Optional list of tool names the sub-agent can use.
                        None means inherit all parent tools (minus blocked).

        Returns:
            A new SubAgent instance.

        Raises:
            RuntimeError: If max depth is reached.
        """
        if not self.can_delegate:
            raise RuntimeError(
                f"Maximum sub-agent depth ({MAX_DEPTH}) reached at depth {self.depth}"
            )

        agent_id = self._next_agent_id()
        sub_agent = SubAgent(
            agent_id=agent_id,
            provider=self.provider,
            tools=self.tools,
            event_bus=self.event_bus,
            config=self.config,
            parent_depth=self.depth + 1,
            model_override=model,
            tool_filter=tool_filter,
        )

        self._active[agent_id] = sub_agent
        logger.info(
            "Created sub-agent %s (depth=%d, model=%s, tools=%s)",
            agent_id, self.depth + 1, model or self.config.model,
            f"{len(tool_filter)} filtered" if tool_filter else "all inherited",
        )

        return sub_agent

    async def delegate(
        self,
        goal: str,
        context: str = "",
        model: str | None = None,
        toolsets: list[str] | None = None,
        timeout: float = _DEFAULT_TIMEOUT_SECONDS,
        max_iterations: int = _DEFAULT_MAX_ITERATIONS,
    ) -> SubAgentResult:
        """Delegate a single task to a sub-agent.

        Args:
            goal: Task description.
            context: Additional context.
            model: Optional model override.
            toolsets: Optional list of allowed tool names.
            timeout: Timeout in seconds.
            max_iterations: Max model iterations.

        Returns:
            SubAgentResult with the task outcome.
        """
        sub_agent = self.create_sub_agent(model=model, tool_filter=toolsets)

        try:
            result = await sub_agent.run(
                goal=goal,
                context=context,
                timeout=timeout,
                max_iterations=max_iterations,
            )
        finally:
            self._active.pop(sub_agent.agent_id, None)

        self._results.append(result)
        return result

    async def delegate_batch(
        self,
        requests: list[DelegationRequest],
        parallel: bool = True,
    ) -> list[SubAgentResult]:
        """Delegate multiple tasks, either in parallel or serially.

        Args:
            requests: List of DelegationRequest objects.
            parallel: If True, run tasks concurrently (up to max_concurrent).
                     If False, run tasks one by one.

        Returns:
            List of SubAgentResult, one per request.
        """
        if not requests:
            return []

        if not parallel:
            # Serial execution
            results = []
            for req in requests:
                result = await self.delegate(
                    goal=req.goal,
                    context=req.context,
                    model=req.model,
                    toolsets=req.toolsets,
                    timeout=req.timeout,
                    max_iterations=req.max_iterations,
                )
                results.append(result)
            return results

        # Parallel execution with concurrency limit
        semaphore = asyncio.Semaphore(self.max_concurrent)

        async def _run_one(req: DelegationRequest) -> SubAgentResult:
            async with semaphore:
                return await self.delegate(
                    goal=req.goal,
                    context=req.context,
                    model=req.model,
                    toolsets=req.toolsets,
                    timeout=req.timeout,
                    max_iterations=req.max_iterations,
                )

        tasks = [_run_one(req) for req in requests]
        return await asyncio.gather(*tasks, return_exceptions=False)

    def get_active_agents(self) -> dict[str, dict[str, Any]]:
        """Get info about currently active sub-agents."""
        return {
            agent_id: {
                "agent_id": agent.agent_id,
                "model": agent.config.model,
                "depth": agent.parent_depth,
                "iterations": agent.iteration,
                "message_count": len(agent.messages),
            }
            for agent_id, agent in self._active.items()
        }

    def get_all_results(self) -> list[SubAgentResult]:
        """Get all results from completed sub-agents."""
        return list(self._results)

    def aggregate_results(self, results: list[SubAgentResult]) -> str:
        """Aggregate multiple sub-agent results into a single summary.

        Args:
            results: List of SubAgentResult objects.

        Returns:
            Formatted summary string suitable for returning to the parent agent.
        """
        if not results:
            return "No sub-agent tasks were executed."

        parts = [f"## Sub-Agent Results ({len(results)} tasks)\n"]
        for i, result in enumerate(results, 1):
            status = "✓" if result.success else "✗"
            parts.append(f"### Task {i}: {status} {result.goal}")
            parts.append(f"- **Model:** {result.model}")
            parts.append(f"- **Iterations:** {result.iterations}")
            parts.append(f"- **Time:** {result.elapsed_seconds:.1f}s")
            parts.append(f"- **Tokens:** {result.input_tokens}↓ / {result.output_tokens}↑")
            if result.error:
                parts.append(f"- **Error:** {result.error}")
            parts.append(f"\n{result.summary}\n")
            parts.append("---")

        return "\n".join(parts)

    def reset(self) -> None:
        """Reset all state for a new session."""
        self._active.clear()
        self._results.clear()
        self._agent_counter = 0
