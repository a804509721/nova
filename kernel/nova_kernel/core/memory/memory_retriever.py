"""Memory Retriever - smart memory retrieval with relevance scoring."""
from __future__ import annotations
import re
from collections import Counter
from typing import Any, Dict, List, Optional
from .memory_store import Memory, MemoryStore


class MemoryRetriever:
    """Smart memory retrieval with relevance scoring."""

    def __init__(self, store: MemoryStore):
        self.store = store
        self._idf_cache: Dict[str, float] = {}

    def _tokenize(self, text: str) -> List[str]:
        """Simple tokenization."""
        return re.findall(r'\w+', text.lower())

    def _compute_tf(self, tokens: List[str]) -> Dict[str, float]:
        """Compute term frequency."""
        counter = Counter(tokens)
        total = len(tokens)
        return {t: c / total for t, c in counter.items()}

    def _compute_idf(self, query_tokens: List[str]) -> Dict[str, float]:
        """Compute inverse document frequency."""
        idf = {}
        n_docs = self.store.count()

        for token in set(query_tokens):
            count = sum(1 for m in self.store.get_all() if token in m.content.lower())
            idf[token] = max(0.1, (n_docs - count + 0.5) / (count + 0.5))

        return idf

    def _score_memory(self, memory: Memory, query_tokens: List[str], idf: Dict[str, float]) -> float:
        """Score a memory against query tokens."""
        memory_tokens = self._tokenize(memory.content)
        memory_tf = self._compute_tf(memory_tokens)

        # TF-IDF score
        tfidf_score = sum(
            memory_tf.get(t, 0) * idf.get(t, 0)
            for t in query_tokens
        )

        # Tag match bonus
        tag_bonus = sum(0.2 for t in query_tokens if t in memory.tags)

        # Importance bonus
        importance_bonus = memory.importance * 0.3

        # Recency bonus (decay over time)
        import time
        hours_since_access = (time.time() - memory.last_accessed) / 3600
        recency_bonus = max(0, 0.2 - hours_since_access * 0.01)

        return tfidf_score + tag_bonus + importance_bonus + recency_bonus

    def retrieve(
        self,
        query: str,
        top_k: int = 5,
        category: str = None,
        min_relevance: float = 0.1,
    ) -> List[Dict[str, Any]]:
        """Retrieve memories relevant to a query."""
        query_tokens = self._tokenize(query)
        if not query_tokens:
            return []

        # Get candidate memories
        candidates = self.store.get_all()
        if category:
            candidates = [m for m in candidates if m.category == category]

        # Compute IDF
        idf = self._compute_idf(query_tokens)

        # Score and rank
        scored = []
        for memory in candidates:
            score = self._score_memory(memory, query_tokens, idf)
            if score >= min_relevance:
                scored.append((memory, score))

        scored.sort(key=lambda x: x[1], reverse=True)

        # Return top-k with scores
        return [
            {
                "memory": memory.to_dict(),
                "relevance_score": score,
            }
            for memory, score in scored[:top_k]
        ]

    def retrieve_for_context(
        self,
        current_code: str = None,
        current_task: str = None,
        recent_messages: List[str] = None,
        top_k: int = 3,
    ) -> List[Dict[str, Any]]:
        """Retrieve memories for context augmentation."""
        queries = []

        if current_code:
            # Extract key terms from code
            code_tokens = re.findall(r'\b[A-Za-z_]\w{2,}\b', current_code)
            queries.extend(code_tokens[:10])

        if current_task:
            queries.append(current_task)

        if recent_messages:
            # Extract key terms from recent messages
            for msg in recent_messages[-3:]:
                tokens = self._tokenize(msg)
                queries.extend(tokens[:5])

        if not queries:
            return []

        # Combine queries
        combined_query = " ".join(queries)
        return self.retrieve(combined_query, top_k=top_k)

    def find_similar(self, memory_id: str, top_k: int = 3) -> List[Dict[str, Any]]:
        """Find memories similar to a given memory."""
        memory = self.store.get(memory_id)
        if not memory:
            return []

        query_tokens = self._tokenize(memory.content)
        idf = self._compute_idf(query_tokens)

        scored = []
        for m in self.store.get_all():
            if m.memory_id == memory_id:
                continue
            score = self._score_memory(m, query_tokens, idf)
            scored.append((m, score))

        scored.sort(key=lambda x: x[1], reverse=True)

        return [
            {
                "memory": m.to_dict(),
                "similarity_score": score,
            }
            for m, score in scored[:top_k]
        ]

    def get_recommendations(self, limit: int = 5) -> List[Dict[str, Any]]:
        """Get memory recommendations based on access patterns."""
        # Get frequently accessed memories
        frequent = sorted(
            self.store.get_all(),
            key=lambda m: m.access_count,
            reverse=True
        )[:limit]

        # Get important but rarely accessed
        important = sorted(
            [m for m in self.store.get_all() if m.access_count < 3],
            key=lambda m: m.importance,
            reverse=True
        )[:limit]

        recommendations = []
        for m in frequent:
            recommendations.append({
                "memory": m.to_dict(),
                "reason": "frequently_accessed",
                "score": m.access_count / 10,
            })

        for m in important:
            if m.memory_id not in [r["memory"]["memory_id"] for r in recommendations]:
                recommendations.append({
                    "memory": m.to_dict(),
                    "reason": "important_underutilized",
                    "score": m.importance,
                })

        return recommendations[:limit]
