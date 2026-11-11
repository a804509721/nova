"""记忆系统。

对外只需要 `MemoryManager`（跨会话记忆的门面），它实现在
`nova_kernel/core/memory_manager.py`。这里只做一次转出，避免调用方
记住两个路径。

原先这个包还带着 `memory_store` / `memory_retriever` / `memory_organizer`
三个模块（621 行），但除彼此之外没有任何调用方，仅因这里的 import 而被
全量加载。2026-11 删除，详见 docs/legacy/removed.md。
"""
from nova_kernel.core.memory_manager import MemoryManager

__all__ = ["MemoryManager"]
