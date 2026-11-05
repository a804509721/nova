"""Event bus for decoupled component communication"""
from __future__ import annotations
import asyncio
import logging
from typing import Callable, Any
from collections import defaultdict

logger = logging.getLogger(__name__)


class EventBus:
    """Pub/sub event bus - components communicate without direct coupling"""

    def __init__(self):
        self._handlers: dict[str, list[Callable]] = defaultdict(list)
        self._async_handlers: dict[str, list[Callable]] = defaultdict(list)

    def on(self, event: str, handler: Callable):
        """Register a synchronous event handler"""
        self._handlers[event].append(handler)

    def on_async(self, event: str, handler: Callable):
        """Register an async event handler"""
        self._async_handlers[event].append(handler)

    def off(self, event: str, handler: Callable):
        """Unregister a handler"""
        if handler in self._handlers[event]:
            self._handlers[event].remove(handler)
        if handler in self._async_handlers[event]:
            self._async_handlers[event].remove(handler)

    def emit(self, event: str, data: Any = None):
        """Emit an event (sync handlers)"""
        for handler in self._handlers[event]:
            try:
                handler(data)
            except Exception as e:
                logger.error("EventBus handler error [%s]: %s", event, e, exc_info=True)

    async def emit_async(self, event: str, data: Any = None):
        """Emit an event (async handlers)"""
        for handler in self._async_handlers[event]:
            try:
                await handler(data)
            except Exception as e:
                logger.error("EventBus async handler error [%s]: %s", event, e, exc_info=True)

    # Common event names
    AGENT_START = "agent.start"
    AGENT_END = "agent.end"
    AGENT_ERROR = "agent.error"
    TOOL_CALL = "tool.call"
    TOOL_RESULT = "tool.result"
    TOOL_APPROVAL_NEEDED = "tool.approval_needed"
    MODEL_CHUNK = "model.chunk"
    MODEL_DONE = "model.done"
    SESSION_SAVE = "session.save"
    SESSION_LOAD = "session.load"
    MEMORY_UPDATE = "memory.update"
    # Sub-agent events
    SUBAGENT_START = "subagent.start"
    SUBAGENT_PROGRESS = "subagent.progress"
    SUBAGENT_DONE = "subagent.done"
    # Context compression events
    CONTEXT_COMPRESSED = "context.compressed"
