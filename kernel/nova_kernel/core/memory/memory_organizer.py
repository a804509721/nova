"""Memory Organizer - organizes and merges memories."""
from __future__ import annotations
import json
import logging
from collections import defaultdict
from typing import Any, Callable, Dict, List, Optional, Set
from .memory_store import Memory, MemoryStore

logger = logging.getLogger(__name__)


class MemoryOrganizer:
    """Organizes and merges memories based on tags and content similarity."""

    def __init__(self, store: MemoryStore, llm_func: Callable = None):
        self.store = store
        self.llm_func = llm_func  # Optional LLM function for smart merging

    def find_overlapping_groups(self, min_overlap: int = 2) -> List[List[str]]:
        """Find groups of memories with overlapping tags."""
        memories = self.store.get_all()
        if len(memories) < 2:
            return []

        # Build tag to memory mapping
        tag_to_memories: Dict[str, Set[str]] = defaultdict(set)
        for m in memories:
            for tag in m.tags:
                tag_to_memories[tag].add(m.memory_id)

        # Find pairs with sufficient overlap
        pairs = []
        for i, m1 in enumerate(memories):
            for m2 in memories[i+1:]:
                overlap = len(set(m1.tags) & set(m2.tags))
                if overlap >= min_overlap:
                    pairs.append((m1.memory_id, m2.memory_id, overlap))

        # Group connected memories
        groups = []
        visited = set()

        for m1_id, m2_id, _ in pairs:
            if m1_id in visited or m2_id in visited:
                continue

            group = set()
            queue = [m1_id]
            while queue:
                current = queue.pop(0)
                if current in visited:
                    continue
                visited.add(current)
                group.add(current)

                # Find connected memories
                for p1, p2, _ in pairs:
                    if p1 == current and p2 not in visited:
                        queue.append(p2)
                    elif p2 == current and p1 not in visited:
                        queue.append(p1)

            if len(group) > 1:
                groups.append(list(group))

        return groups

    def merge_memories(
        self,
        memory_ids: List[str],
        strategy: str = "concatenate",
    ) -> Optional[Memory]:
        """Merge multiple memories into one."""
        memories = [self.store.get(mid) for mid in memory_ids]
        memories = [m for m in memories if m is not None]

        if len(memories) < 2:
            return None

        if strategy == "concatenate":
            merged_content = "\n\n---\n\n".join(m.content for m in memories)
        elif strategy == "llm" and self.llm_func:
            merged_content = self._llm_merge(memories)
        else:
            merged_content = memories[0].content

        # Merge tags (union)
        all_tags = set()
        for m in memories:
            all_tags.update(m.tags)

        # Use highest importance
        max_importance = max(m.importance for m in memories)

        # Create merged memory
        merged = self.store.add(
            content=merged_content,
            tags=list(all_tags),
            category=memories[0].category,
            importance=max_importance,
            metadata={
                "merged_from": memory_ids,
                "merge_strategy": strategy,
            }
        )

        # Delete original memories
        for mid in memory_ids:
            self.store.delete(mid)

        logger.info(f"Merged {len(memory_ids)} memories into {merged.memory_id}")
        return merged

    def _llm_merge(self, memories: List[Memory]) -> str:
        """Use LLM to merge memories intelligently."""
        if not self.llm_func:
            return "\n\n".join(m.content for m in memories)

        prompt = "Merge the following related memories into a single coherent summary:\n\n"
        for i, m in enumerate(memories, 1):
            prompt += f"Memory {i}:\n{m.content}\n\n"

        prompt += "Merged result:"

        try:
            return self.llm_func(prompt)
        except Exception as e:
            logger.error(f"LLM merge failed: {e}")
            return "\n\n".join(m.content for m in memories)

    def organize_by_category(self) -> Dict[str, List[str]]:
        """Organize memories by category."""
        categories: Dict[str, List[str]] = defaultdict(list)
        for m in self.store.get_all():
            categories[m.category].append(m.memory_id)
        return dict(categories)

    def organize_by_tags(self) -> Dict[str, List[str]]:
        """Organize memories by tags."""
        tags: Dict[str, List[str]] = defaultdict(list)
        for m in self.store.get_all():
            for tag in m.tags:
                tags[tag].append(m.memory_id)
        return dict(tags)

    def find_duplicates(self) -> List[List[str]]:
        """Find duplicate or near-duplicate memories."""
        memories = self.store.get_all()
        duplicates = []

        for i, m1 in enumerate(memories):
            for m2 in memories[i+1:]:
                # Simple similarity check
                words1 = set(m1.content.lower().split())
                words2 = set(m2.content.lower().split())
                if not words1 or not words2:
                    continue

                overlap = len(words1 & words2)
                similarity = overlap / min(len(words1), len(words2))

                if similarity > 0.8:
                    duplicates.append([m1.memory_id, m2.memory_id])

        return duplicates

    def cleanup_old_memories(self, max_age_days: int = 30, min_access: int = 1):
        """Remove old, rarely accessed memories."""
        import time
        cutoff = time.time() - (max_age_days * 86400)

        to_remove = []
        for m in self.store.get_all():
            if m.last_accessed < cutoff and m.access_count < min_access:
                to_remove.append(m.memory_id)

        for mid in to_remove:
            self.store.delete(mid)

        logger.info(f"Cleaned up {len(to_remove)} old memories")
        return len(to_remove)

    def get_organization_summary(self) -> Dict[str, Any]:
        """Get a summary of memory organization."""
        memories = self.store.get_all()

        categories = defaultdict(int)
        tags = defaultdict(int)
        importance_dist = {"high": 0, "medium": 0, "low": 0}

        for m in memories:
            categories[m.category] += 1
            for tag in m.tags:
                tags[tag] += 1

            if m.importance >= 0.7:
                importance_dist["high"] += 1
            elif m.importance >= 0.4:
                importance_dist["medium"] += 1
            else:
                importance_dist["low"] += 1

        return {
            "total_memories": len(memories),
            "categories": dict(categories),
            "top_tags": dict(sorted(tags.items(), key=lambda x: x[1], reverse=True)[:10]),
            "importance_distribution": importance_dist,
            "overlapping_groups": len(self.find_overlapping_groups()),
            "duplicates": len(self.find_duplicates()),
        }

    def auto_organize(self, min_overlap: int = 2):
        """Automatically organize memories by merging overlapping groups."""
        groups = self.find_overlapping_groups(min_overlap)
        merged_count = 0

        for group in groups:
            if len(group) >= 2 and len(group) <= 5:  # Don't merge too many
                self.merge_memories(group, strategy="concatenate")
                merged_count += 1

        logger.info(f"Auto-organized: merged {merged_count} groups")
        return merged_count
