"""Memory manager - three-layer persistent memory system.

Layers:
  - Short-term: current session context (auto-managed, ephemeral)
  - Project: project-specific rules and knowledge (.devagent/memory.yaml)
  - Global: user preferences and patterns (~/.devagent/memory.yaml)

Each entry is tagged with metadata for search and retrieval.
"""
from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from devagent.core.semantic_memory import SemanticMemoryIndex


@dataclass
class MemoryEntry:
    """A single memory entry with metadata."""
    text: str
    tags: list[str] = field(default_factory=list)
    source: str = ""          # "user", "auto", "session"
    created_at: float = 0.0   # unix timestamp
    priority: int = 0          # higher = more important

    def __post_init__(self):
        if not self.created_at:
            self.created_at = time.time()

    def to_dict(self) -> dict[str, Any]:
        return {
            "text": self.text,
            "tags": self.tags,
            "source": self.source,
            "created_at": self.created_at,
            "priority": self.priority,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MemoryEntry:
        if isinstance(data, str):
            # Backwards compat: plain string entries
            return cls(text=data)
        return cls(
            text=data.get("text", ""),
            tags=data.get("tags", []),
            source=data.get("source", ""),
            created_at=data.get("created_at", 0),
            priority=data.get("priority", 0),
        )


@dataclass
class MemoryLayer:
    """A single memory layer with tagged entries."""
    name: str
    entries: list[MemoryEntry] = field(default_factory=list)
    max_entries: int = 200

    def add(
        self,
        text: str,
        tags: list[str] | None = None,
        source: str = "",
        priority: int = 0,
    ) -> MemoryEntry:
        """Add an entry, deduplicating by text."""
        # Deduplicate
        for existing in self.entries:
            if existing.text == text:
                # Update tags if new ones provided
                if tags:
                    for t in tags:
                        if t not in existing.tags:
                            existing.tags.append(t)
                return existing

        entry = MemoryEntry(text=text, tags=tags or [], source=source, priority=priority)
        self.entries.append(entry)

        # Prune if over limit (remove lowest priority, oldest first)
        if len(self.entries) > self.max_entries:
            self.entries.sort(key=lambda e: (-e.priority, e.created_at))
            self.entries = self.entries[: self.max_entries]

        return entry

    def remove(self, text: str) -> bool:
        """Remove an entry by text match."""
        before = len(self.entries)
        self.entries = [e for e in self.entries if e.text != text]
        return len(self.entries) < before

    def search(self, query: str, tags: list[str] | None = None) -> list[MemoryEntry]:
        """Search entries by text content and/or tags."""
        results = []
        query_lower = query.lower() if query else ""
        tag_set = set(tags) if tags else set()

        for entry in self.entries:
            # Tag filter
            if tag_set and not tag_set.intersection(entry.tags):
                continue
            # Text filter
            if query_lower and query_lower not in entry.text.lower():
                continue
            results.append(entry)

        # Sort by priority (desc) then recency (desc)
        results.sort(key=lambda e: (-e.priority, -e.created_at))
        return results

    def get_text(self) -> str:
        """Get all entries as formatted text."""
        if not self.entries:
            return ""
        lines = []
        for e in self.entries:
            tag_str = f" [{', '.join(e.tags)}]" if e.tags else ""
            lines.append(f"- {e.text}{tag_str}")
        return "\n".join(lines)

    def to_list(self) -> list[dict[str, Any]]:
        """Serialize entries for YAML/JSON."""
        return [e.to_dict() for e in self.entries]

    def from_list(self, data: list) -> None:
        """Deserialize entries from YAML/JSON."""
        self.entries = []
        for item in data:
            self.entries.append(MemoryEntry.from_dict(item))


# Auto-extraction patterns
_AUTO_PATTERNS = [
    # User preferences
    (r"(?:我|我们|I|we)\s*(?:喜欢|偏好|prefer|like)\s*(.+?)(?:[。.，,；;]|$)", "preference"),
    (r"(?:不要|别|don'?t|never)\s*(.+?)(?:[。.，,；;]|$)", "avoid"),
    # Technical facts
    (r"(?:用的是|使用|using|uses)\s*(.+?)(?:[。.，,；;]|$)", "tech-stack"),
    (r"(?:项目|project)\s*(?:叫|名为|is called|name)\s*[\"']?(.+?)[\"']?(?:[。.，,；;]|$)", "project"),
    # Environment
    (r"(?:系统|OS|system)\s*(?:是|is)\s*(.+?)(?:[。.，,；;]|$)", "environment"),
    (r"(?:Python|Node|Go|Rust)\s*(?:版本|version)\s*(?:是|is)?\s*(\S+)", "environment"),
    # Code patterns
    (r"(?:函数|function|def)\s+(\w+)\s*(?:\(|——|—)\s*(.+?)(?:[。.，,；;]|$)", "code-pattern"),
    (r"(?:bug|错误|error|issue)\s*[:：]\s*(.+?)(?:[。.，,；;]|$)", "bug"),
    # Decisions
    (r"(?:决定|decided|chose|选择)\s*(?:用|to use|使用)?\s*(.+?)(?:[。.，,；;]|$)", "decision"),
    # Names & people
    (r"(?:我叫|my name is|我是|I am)\s*(.+?)(?:[。.，,；;]|$)", "identity"),
]

class MemoryManager:
    """
    Three-layer memory system with search, auto-extraction, and persistence.

    Layers (by priority):
      1. Global (~/.devagent/memory.yaml) — user preferences, patterns
      2. Project (.devagent/memory.yaml) — project-specific knowledge
      3. Short-term (ephemeral) — current session context
    """

    def __init__(self, workspace: str = "."):
        self.workspace = workspace
        self.short_term = MemoryLayer(name="short_term", max_entries=100)
        self.project = MemoryLayer(name="project", max_entries=200)
        self.global_mem = MemoryLayer(name="global", max_entries=500)
        self._auto_extract_enabled = True
        self._semantic_index = SemanticMemoryIndex()
        self._load_persistent()
        self._rebuild_semantic_index()

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------

    def _load_persistent(self):
        """Load persistent memory from disk."""
        # Global memory
        global_path = os.path.expanduser("~/.devagent/memory.yaml")
        if os.path.exists(global_path):
            try:
                with open(global_path) as f:
                    data = yaml.safe_load(f) or {}
                self.global_mem.from_list(data.get("entries", []))
            except Exception:
                pass

        # Project memory
        project_path = os.path.join(self.workspace, ".devagent/memory.yaml")
        if os.path.exists(project_path):
            try:
                with open(project_path) as f:
                    data = yaml.safe_load(f) or {}
                self.project.from_list(data.get("entries", []))
            except Exception:
                pass

    def save_project(self):
        """Save project memory to disk."""
        project_dir = os.path.join(self.workspace, ".devagent")
        os.makedirs(project_dir, exist_ok=True)
        path = os.path.join(project_dir, "memory.yaml")
        with open(path, "w") as f:
            yaml.dump(
                {"entries": self.project.to_list()},
                f, allow_unicode=True, default_flow_style=False,
            )

    def save_global(self):
        """Save global memory to disk."""
        path = os.path.expanduser("~/.devagent/memory.yaml")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            yaml.dump(
                {"entries": self.global_mem.to_list()},
                f, allow_unicode=True, default_flow_style=False,
            )

    # ------------------------------------------------------------------
    # Add / Remove
    # ------------------------------------------------------------------

    def add_short_term(self, text: str, tags: list[str] | None = None, priority: int = 0) -> MemoryEntry:
        """Add a short-term (session) memory entry."""
        entry = self.short_term.add(text, tags=tags, source="session", priority=priority)
        self._rebuild_semantic_index()
        return entry

    def add_project(self, text: str, tags: list[str] | None = None, priority: int = 0) -> MemoryEntry:
        """Add a project memory entry (persisted)."""
        entry = self.project.add(text, tags=tags, source="user", priority=priority)
        self.save_project()
        self._rebuild_semantic_index()
        return entry

    def add_global(self, text: str, tags: list[str] | None = None, priority: int = 0) -> MemoryEntry:
        """Add a global memory entry (persisted)."""
        entry = self.global_mem.add(text, tags=tags, source="user", priority=priority)
        self.save_global()
        self._rebuild_semantic_index()
        return entry

    def remove_project(self, text: str) -> bool:
        """Remove a project memory entry."""
        result = self.project.remove(text)
        if result:
            self.save_project()
        return result

    def remove_global(self, text: str) -> bool:
        """Remove a global memory entry."""
        result = self.global_mem.remove(text)
        if result:
            self.save_global()
        return result

    # ------------------------------------------------------------------
    # Search
    # ------------------------------------------------------------------

    def _rebuild_semantic_index(self):
        """Rebuild the semantic search index from all layers."""
        self._semantic_index = SemanticMemoryIndex()
        for entry in self.global_mem.entries:
            self._semantic_index.add(entry.text, entry.tags, entry.source, entry.created_at, entry.priority)
        for entry in self.project.entries:
            self._semantic_index.add(entry.text, entry.tags, entry.source, entry.created_at, entry.priority)
        for entry in self.short_term.entries:
            self._semantic_index.add(entry.text, entry.tags, entry.source, entry.created_at, entry.priority)

    def search(self, query: str, tags: list[str] | None = None, layer: str | None = None,
               use_semantic: bool = True) -> list[tuple[str, MemoryEntry]]:
        """Search across memory layers with optional semantic search.
        If use_semantic=True and query is non-empty, uses TF-IDF semantic search
        with time decay and priority boosting. Otherwise falls back to substring match.
        """
        if use_semantic and query and query.strip():
            # Semantic search across all layers
            scored = self._semantic_index.search(query, top_k=15, tags=tags)
            results = []
            for r in scored:
                # Find which layer this entry belongs to
                layer_name = "short_term"  # default
                for name, mem in [("global", self.global_mem), ("project", self.project), ("short_term", self.short_term)]:
                    for e in mem.entries:
                        if e.text == r.text:
                            layer_name = name
                            break
                if layer and layer_name != layer:
                    continue
                entry = MemoryEntry(text=r.text, tags=r.tags, source=r.source, created_at=r.created_at, priority=r.priority)
                results.append((layer_name, entry))
            return results
        # Fallback: substring search
        results = []
        layers = {
            "global": self.global_mem,
            "project": self.project,
            "short_term": self.short_term,
        }
        if layer:
            layers = {layer: layers[layer]}

        for name, mem in layers.items():
            for entry in mem.search(query, tags=tags):
                results.append((name, entry))

        # Sort by priority then recency
        results.sort(key=lambda x: (-x[1].priority, -x[1].created_at))
        return results

    def get_by_tags(self, tags: list[str]) -> list[tuple[str, MemoryEntry]]:
        """Get all entries matching any of the given tags."""
        return self.search("", tags=tags)

    # ------------------------------------------------------------------
    # Auto-extraction from user messages
    # ------------------------------------------------------------------

    def auto_extract(self, user_message: str) -> list[MemoryEntry]:
        """Extract facts from a user message and add to short-term memory.

        Returns list of newly extracted entries.
        """
        if not self._auto_extract_enabled:
            return []

        extracted = []
        for pattern, tag in _AUTO_PATTERNS:
            matches = re.findall(pattern, user_message, re.IGNORECASE)
            for match in matches:
                text = match.strip()
                if len(text) < 2 or len(text) > 200:
                    continue
                entry = self.short_term.add(text, tags=[tag, "auto-extracted"], source="auto")
                extracted.append(entry)
        if extracted:
            self._rebuild_semantic_index()

        return extracted

    # ------------------------------------------------------------------
    # Context building (for prompt injection)
    # ------------------------------------------------------------------

    def get_context(self) -> str:
        """Get all memory as context string for the model."""
        parts = []
        if self.global_mem.entries:
            parts.append(f"### User Preferences & Patterns\n{self.global_mem.get_text()}")
        if self.project.entries:
            parts.append(f"### Project Knowledge\n{self.project.get_text()}")
        if self.short_term.entries:
            parts.append(f"### Session Context\n{self.short_term.get_text()}")
        return "\n\n".join(parts)

    # ------------------------------------------------------------------
    # Export / Import
    # ------------------------------------------------------------------

    def export_json(self) -> str:
        """Export all memory as JSON string."""
        data = {
            "global": self.global_mem.to_list(),
            "project": self.project.to_list(),
            "short_term": self.short_term.to_list(),
        }
        return json.dumps(data, ensure_ascii=False, indent=2)

    def import_json(self, json_str: str, layer: str = "global") -> int:
        """Import entries from JSON string into specified layer.

        Returns number of entries imported.
        """
        data = json.loads(json_str)
        if isinstance(data, dict) and "entries" in data:
            entries_data = data["entries"]
        elif isinstance(data, dict) and any(k in data for k in ("global", "project", "short_term")):
            # Full export format: collect entries from all layers
            entries_data = []
            for k in ("global", "project", "short_term"):
                entries_data.extend(data.get(k, []))
        elif isinstance(data, list):
            entries_data = data
        else:
            return 0

        target = {"global": self.global_mem, "project": self.project, "short_term": self.short_term}
        mem = target.get(layer, self.global_mem)

        count = 0
        for item in entries_data:
            entry = MemoryEntry.from_dict(item)
            mem.add(entry.text, tags=entry.tags, source=entry.source, priority=entry.priority)
            count += 1

        # Persist
        if layer == "global":
            self.save_global()
        elif layer == "project":
            self.save_project()

        return count

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    def stats(self) -> dict[str, Any]:
        """Return memory statistics."""
        return {
            "global_entries": len(self.global_mem.entries),
            "project_entries": len(self.project.entries),
            "short_term_entries": len(self.short_term.entries),
            "total_entries": (
                len(self.global_mem.entries)
                + len(self.project.entries)
                + len(self.short_term.entries)
            ),
        }

    def clear_short_term(self):
        """Clear short-term memory (e.g., on new session)."""
        self.short_term.entries.clear()
