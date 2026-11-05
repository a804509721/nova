"""Task Reflection — automatic experience sedimentation.

After each task completion, the agent reflects on:
  - What worked well (patterns to repeat)
  - What went wrong (pitfalls to avoid)
  - What was learned (knowledge to remember)

These reflections are automatically saved to the memory system,
giving DevAgent the ability to learn from experience — the "soul"
that makes it feel alive and growing.

Inspired by Jarvis's methodology sedimentation system.
"""
from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any

from nova_kernel.core.interfaces import (
    Message, Role, Provider, AgentConfig,
)
from nova_kernel.core.memory import MemoryManager
from nova_kernel.core.event_bus import EventBus

logger = logging.getLogger(__name__)

# Forward reference for RulesManager (avoid circular import)
_RULES_MANAGER_CLS = None

def _get_rules_manager_class():
    """Lazy import of RulesManager to avoid circular dependency."""
    global _RULES_MANAGER_CLS
    if _RULES_MANAGER_CLS is None:
        try:
            from nova_kernel.core.rules_manager import RulesManager
            _RULES_MANAGER_CLS = RulesManager
        except ImportError:
            pass
    return _RULES_MANAGER_CLS

# Reflection prompt template
_REFLECTION_PROMPT = """You are a reflection engine for an AI coding assistant.

Analyze the completed task and extract lessons learned.

## Task Summary
{task_summary}

## Conversation Messages (key turns)
{conversation_excerpt}

## Instructions
Output a JSON object with these fields:
{{
  "patterns": ["list of successful patterns to repeat"],
  "pitfalls": ["list of mistakes or issues to avoid"],
  "knowledge": ["list of facts or techniques learned"],
  "tool_suggestions": ["list of tool improvements or new tools needed"],
  "difficulty": "easy|medium|hard|expert",
  "tags": ["relevant", "topic", "tags"]
}}

Focus on ACTIONABLE insights. Be specific — include file paths, error messages, command patterns.
If nothing noteworthy, return empty arrays.
Output ONLY the JSON, no explanations.
"""


@dataclass
class ReflectionResult:
    """Result of a task reflection."""
    patterns: list[str] = field(default_factory=list)
    pitfalls: list[str] = field(default_factory=list)
    knowledge: list[str] = field(default_factory=list)
    tool_suggestions: list[str] = field(default_factory=list)
    difficulty: str = "medium"
    tags: list[str] = field(default_factory=list)
    timestamp: float = 0.0

    def __post_init__(self):
        if not self.timestamp:
            self.timestamp = time.time()

    @property
    def has_insights(self) -> bool:
        return bool(self.patterns or self.pitfalls or self.knowledge)

    def to_dict(self) -> dict[str, Any]:
        return {
            "patterns": self.patterns,
            "pitfalls": self.pitfalls,
            "knowledge": self.knowledge,
            "tool_suggestions": self.tool_suggestions,
            "difficulty": self.difficulty,
            "tags": self.tags,
            "timestamp": self.timestamp,
        }


class TaskReflector:
    """Automatic task reflection and experience sedimentation.

    Listens for AGENT_END events and triggers reflection when appropriate.
    Saves insights to the memory system for future reference.
    """

    def __init__(
        self,
        provider: Provider,
        memory: MemoryManager,
        event_bus: EventBus,
        rules_manager: Any | None = None,
    ):
        self.provider = provider
        self.memory = memory
        self.event_bus = event_bus
        self.rules_manager = rules_manager
        self._reflection_history: list[ReflectionResult] = []
        self._min_messages_for_reflection: int = 6  # Skip trivial conversations
        self._enabled: bool = True

        # Register for agent end events
        self.event_bus.on_async(EventBus.AGENT_END, self._on_agent_end)

    def enable(self, enabled: bool = True) -> None:
        """Enable or disable automatic reflection."""
        self._enabled = enabled

    async def _on_agent_end(self, data: dict[str, Any]) -> None:
        """Handle agent end event — trigger reflection if appropriate."""
        if not self._enabled:
            return

        iterations = data.get("iterations", 0)
        messages_count = data.get("messages", 0)

        # Skip trivial conversations
        if messages_count < self._min_messages_for_reflection:
            return

        # Skip if provider is not available
        if not self.provider:
            return

        try:
            # We don't have direct access to messages here, so we use
            # the memory system's short-term context
            logger.info("Task reflection triggered (%d messages, %d iterations)", messages_count, iterations)
        except Exception as e:
            logger.warning("Task reflection trigger failed: %s", e)

    async def reflect(
        self,
        messages: list[Message],
        task_summary: str | None = None,
    ) -> ReflectionResult:
        """Perform reflection on a completed task.

        Args:
            messages: The conversation messages.
            task_summary: Optional summary of what was accomplished.

        Returns:
            ReflectionResult with extracted insights.
        """
        if not self.provider:
            return ReflectionResult()

        # Build conversation excerpt (last 20 messages max)
        excerpt = self._build_excerpt(messages[-20:])

        # Generate task summary if not provided
        if not task_summary:
            user_msgs = [m for m in messages if m.role == Role.USER]
            task_summary = user_msgs[0].content[:200] if user_msgs else "Unknown task"

        prompt = _REFLECTION_PROMPT.format(
            task_summary=task_summary,
            conversation_excerpt=excerpt,
        )

        try:
            config = AgentConfig(model="", max_tokens=1024, temperature=0.3)
            response = await self.provider.chat(
                messages=[Message(role=Role.USER, content=prompt)],
                config=config,
            )

            text = (response.content or "").strip()
            # Strip markdown fences
            if text.startswith("```"):
                text = text.split("\n", 1)[-1].rsplit("```", 1)[0]

            data = json.loads(text)
            result = ReflectionResult(
                patterns=data.get("patterns", []),
                pitfalls=data.get("pitfalls", []),
                knowledge=data.get("knowledge", []),
                tool_suggestions=data.get("tool_suggestions", []),
                difficulty=data.get("difficulty", "medium"),
                tags=data.get("tags", []),
            )

            # Save to memory
            if result.has_insights:
                self._save_to_memory(result)
                self._reflection_history.append(result)

                await self.event_bus.emit_async("reflection.completed", result.to_dict())
                logger.info(
                    "Reflection complete: %d patterns, %d pitfalls, %d knowledge items",
                    len(result.patterns), len(result.pitfalls), len(result.knowledge),
                )

            return result

        except Exception as e:
            logger.warning("Task reflection failed: %s", e)
            return ReflectionResult()

    def _save_to_memory(self, reflection: ReflectionResult) -> None:
        """Save reflection insights to memory AND evolve rules."""
        # Save patterns as "learned patterns"
        for pattern in reflection.patterns:
            self.memory.add_project(
                text=f"[Pattern] {pattern}",
                tags=["reflection", "pattern"] + reflection.tags,
                priority=3,
            )

        # Save pitfalls as warnings
        for pitfall in reflection.pitfalls:
            self.memory.add_project(
                text=f"[Pitfall] {pitfall}",
                tags=["reflection", "pitfall"] + reflection.tags,
                priority=4,  # Higher priority — avoid repeating mistakes
            )

        # Save knowledge as general facts
        for knowledge in reflection.knowledge:
            self.memory.add_global(
                text=f"[Learned] {knowledge}",
                tags=["reflection", "knowledge"] + reflection.tags,
                priority=2,
            )

        # Evolve rules from reflection (the "进化" mechanism)
        if self.rules_manager:
            try:
                import asyncio
                # If we're in an async context, schedule the coroutine
                loop = asyncio.get_event_loop()
                if loop.is_running():
                    # Can't await in sync context, create a task
                    asyncio.ensure_future(self.rules_manager.evolve_from_reflection(
                        patterns=reflection.patterns,
                        pitfalls=reflection.pitfalls,
                        knowledge=reflection.knowledge,
                        tags=reflection.tags,
                    ))
                else:
                    loop.run_until_complete(self.rules_manager.evolve_from_reflection(
                        patterns=reflection.patterns,
                        pitfalls=reflection.pitfalls,
                        knowledge=reflection.knowledge,
                        tags=reflection.tags,
                    ))
            except Exception as e:
                logger.debug("Rule evolution from reflection failed: %s", e)

    def _build_excerpt(self, messages: list[Message]) -> str:
        """Build a concise conversation excerpt for reflection."""
        parts: list[str] = []
        for msg in messages:
            role = msg.role.value if isinstance(msg.role, Role) else str(msg.role)
            content = msg.content if isinstance(msg.content, str) else str(msg.content)

            # Truncate long messages
            if len(content) > 500:
                content = content[:300] + "\n...[truncated]...\n" + content[-150:]

            # Include tool call names
            if msg.tool_calls:
                tc_names = ", ".join(tc.name for tc in msg.tool_calls)
                content += f"\n[Tools: {tc_names}]"

            parts.append(f"[{role.upper()}]: {content[:300]}")

        return "\n\n".join(parts)

    def get_history(self) -> list[dict[str, Any]]:
        """Get reflection history."""
        return [r.to_dict() for r in self._reflection_history]
