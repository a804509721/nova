"""Memory Store - persistent memory storage for DevAgent."""
from __future__ import annotations
import json
import os
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional


@dataclass
class Memory:
    """Represents a single memory entry."""
    memory_id: str
    content: str
    tags: List[str] = field(default_factory=list)
    category: str = "general"
    importance: float = 0.5  # 0-1
    created_at: float = 0
    last_accessed: float = 0
    access_count: int = 0
    metadata: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "memory_id": self.memory_id,
            "content": self.content,
            "tags": self.tags,
            "category": self.category,
            "importance": self.importance,
            "created_at": self.created_at,
            "last_accessed": self.last_accessed,
            "access_count": self.access_count,
            "metadata": self.metadata,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> Memory:
        return cls(**data)


class MemoryStore:
    """Persistent memory storage."""

    def __init__(self, storage_dir: str = None):
        self.storage_dir = Path(storage_dir or os.path.expanduser("~/.devagent/memory"))
        self.storage_dir.mkdir(parents=True, exist_ok=True)
        self._memories: Dict[str, Memory] = {}
        self._load_all()

    def _load_all(self):
        """Load all memories from disk."""
        for file in self.storage_dir.glob("*.json"):
            try:
                with open(file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    memory = Memory.from_dict(data)
                    self._memories[memory.memory_id] = memory
            except Exception:
                pass

    def _save(self, memory: Memory):
        """Save a memory to disk."""
        file = self.storage_dir / f"{memory.memory_id}.json"
        with open(file, 'w', encoding='utf-8') as f:
            json.dump(memory.to_dict(), f, indent=2, ensure_ascii=False)

    def add(
        self,
        content: str,
        tags: List[str] = None,
        category: str = "general",
        importance: float = 0.5,
        metadata: Dict[str, Any] = None,
    ) -> Memory:
        """Add a new memory."""
        memory = Memory(
            memory_id=str(uuid.uuid4()),
            content=content,
            tags=tags or [],
            category=category,
            importance=importance,
            created_at=time.time(),
            last_accessed=time.time(),
            metadata=metadata or {},
        )
        self._memories[memory.memory_id] = memory
        self._save(memory)
        return memory

    def get(self, memory_id: str) -> Optional[Memory]:
        """Get a memory by ID."""
        memory = self._memories.get(memory_id)
        if memory:
            memory.last_accessed = time.time()
            memory.access_count += 1
            self._save(memory)
        return memory

    def update(self, memory_id: str, **kwargs) -> Optional[Memory]:
        """Update a memory."""
        memory = self._memories.get(memory_id)
        if not memory:
            return None

        for key, value in kwargs.items():
            if hasattr(memory, key):
                setattr(memory, key, value)

        memory.last_accessed = time.time()
        self._save(memory)
        return memory

    def delete(self, memory_id: str) -> bool:
        """Delete a memory."""
        if memory_id not in self._memories:
            return False

        del self._memories[memory_id]
        file = self.storage_dir / f"{memory_id}.json"
        if file.exists():
            file.unlink()
        return True

    def search(
        self,
        query: str = None,
        tags: List[str] = None,
        category: str = None,
        min_importance: float = None,
        limit: int = 10,
    ) -> List[Memory]:
        """Search memories."""
        results = []

        for memory in self._memories.values():
            # Filter by category
            if category and memory.category != category:
                continue

            # Filter by importance
            if min_importance and memory.importance < min_importance:
                continue

            # Filter by tags
            if tags and not any(t in memory.tags for t in tags):
                continue

            # Filter by query (simple text match)
            if query and query.lower() not in memory.content.lower():
                continue

            results.append(memory)

        # Sort by importance and recency
        results.sort(key=lambda m: (m.importance, m.last_accessed), reverse=True)
        return results[:limit]

    def get_by_category(self, category: str) -> List[Memory]:
        """Get all memories in a category."""
        return [m for m in self._memories.values() if m.category == category]

    def get_by_tags(self, tags: List[str]) -> List[Memory]:
        """Get memories matching any of the tags."""
        return [m for m in self._memories.values() if any(t in m.tags for t in tags)]

    def get_recent(self, limit: int = 10) -> List[Memory]:
        """Get most recently accessed memories."""
        sorted_memories = sorted(
            self._memories.values(),
            key=lambda m: m.last_accessed,
            reverse=True
        )
        return sorted_memories[:limit]

    def get_important(self, limit: int = 10) -> List[Memory]:
        """Get most important memories."""
        sorted_memories = sorted(
            self._memories.values(),
            key=lambda m: m.importance,
            reverse=True
        )
        return sorted_memories[:limit]

    def get_all(self) -> List[Memory]:
        """Get all memories."""
        return list(self._memories.values())

    def count(self) -> int:
        """Get total number of memories."""
        return len(self._memories)

    def clear(self):
        """Clear all memories."""
        self._memories.clear()
        for file in self.storage_dir.glob("*.json"):
            file.unlink()

    def get_stats(self) -> Dict[str, Any]:
        """Get memory store statistics."""
        categories = {}
        for m in self._memories.values():
            categories[m.category] = categories.get(m.category, 0) + 1

        return {
            "total_memories": len(self._memories),
            "categories": categories,
            "avg_importance": sum(m.importance for m in self._memories.values()) / max(1, len(self._memories)),
        }
