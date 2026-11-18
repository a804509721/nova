"""Semantic Memory — embedding-based search with memory decay.

Drop-in replacement for the simple substring search in memory.py.
Uses TF-IDF vectors for semantic similarity (no external API needed).

Features:
  - TF-IDF semantic search (cosine similarity)
  - Time-based memory decay (older memories score lower)
  - Priority boosting (higher priority = higher relevance)
  - CJK-aware tokenization
"""
from __future__ import annotations

import logging
import math
import time
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)

# Try importing sklearn for TF-IDF
try:
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.metrics.pairwise import cosine_similarity
    import numpy as np
    _HAS_SKLEARN = True
except ImportError:
    _HAS_SKLEARN = False
    logger.warning("scikit-learn not installed — semantic search disabled (pip install scikit-learn)")


# Memory decay half-life in days
_DECAY_HALF_LIFE_DAYS = 30

# Minimum similarity threshold for semantic search
_MIN_SIMILARITY = 0.05


def _tokenize_cjk(text: str) -> list[str]:
    """Simple tokenizer that handles CJK characters (unigrams) + word splits."""
    tokens = []
    current_word = []
    for char in text:
        if ord(char) > 0x2E80:  # CJK range
            if current_word:
                tokens.append("".join(current_word))
                current_word = []
            tokens.append(char)  # CJK unigram
        elif char.isalnum():
            current_word.append(char)
        else:
            if current_word:
                tokens.append("".join(current_word))
                current_word = []
    if current_word:
        tokens.append("".join(current_word))
    return tokens


def _compute_decay_score(created_at: float, now: float | None = None) -> float:
    """Compute memory decay score based on age.

    Uses exponential decay with configurable half-life.
    Returns 0.0-1.0 (1.0 = fresh, 0.0 = very old).
    """
    if now is None:
        now = time.time()
    age_days = max(0, (now - created_at) / 86400)
    decay = math.exp(-0.693 * age_days / _DECAY_HALF_LIFE_DAYS)
    return decay


@dataclass
class ScoredResult:
    """A memory entry with its relevance score."""
    text: str
    score: float
    tags: list[str] = field(default_factory=list)
    source: str = ""
    created_at: float = 0.0
    priority: int = 0


class SemanticMemoryIndex:
    """TF-IDF based semantic search over memory entries.

    Rebuilds index on demand (lazy). Handles CJK text.
    """

    def __init__(self):
        self._entries: list[dict] = []  # [{text, tags, source, created_at, priority}]
        self._vectorizer: TfidfVectorizer | None = None
        self._tfidf_matrix = None
        self._dirty = True

    def add(self, text: str, tags: list[str] = None, source: str = "",
            created_at: float = 0, priority: int = 0):
        """Add an entry to the index."""
        self._entries.append({
            "text": text,
            "tags": tags or [],
            "source": source,
            "created_at": created_at or time.time(),
            "priority": priority,
        })
        self._dirty = True

    def load_from_entries(self, entries: list):
        """Bulk load from MemoryEntry objects."""
        self._entries = []
        for e in entries:
            self._entries.append({
                "text": e.text,
                "tags": e.tags,
                "source": e.source,
                "created_at": e.created_at,
                "priority": e.priority,
            })
        self._dirty = True

    def _rebuild_index(self):
        """Rebuild TF-IDF index from current entries."""
        if not _HAS_SKLEARN or not self._entries:
            self._vectorizer = None
            self._tfidf_matrix = None
            self._dirty = False
            return

        texts = [" ".join(_tokenize_cjk(e["text"])) for e in self._entries]

        self._vectorizer = TfidfVectorizer(
            max_features=5000,
            ngram_range=(1, 2),
            sublinear_tf=True,
            # 默认 token_pattern 是 (?u)\b\w\w+\b —— 要求至少两个字符，
            # 会把 _tokenize_cjk 产出的中文单字全部滤掉，导致 fit_transform
            # 抛 ValueError 被吞成 vectorizer=None，中文查询恒空。
            token_pattern=r"(?u)\b\w+\b",
        )
        try:
            self._tfidf_matrix = self._vectorizer.fit_transform(texts)
        except ValueError:
            # Empty vocabulary (all stop words?)
            self._vectorizer = None
            self._tfidf_matrix = None

        self._dirty = False

    def search(self, query: str, top_k: int = 10,
               tags: list[str] = None) -> list[ScoredResult]:
        """Semantic search with decay and priority boosting.

        Combines:
        - TF-IDF cosine similarity (0-1)
        - Time decay (0-1, newer = higher)
        - Priority boost (additive)

        Returns top_k results sorted by final score.
        """
        if not self._entries:
            return []

        if self._dirty:
            self._rebuild_index()

        # Tag filter
        candidates = []
        candidate_indices = []
        tag_set = set(tags) if tags else set()
        for i, e in enumerate(self._entries):
            if tag_set and not tag_set.intersection(e["tags"]):
                continue
            candidates.append(e)
            candidate_indices.append(i)

        if not candidates:
            return []

        # If no sklearn or no vectorizer, fall back to substring
        if not _HAS_SKLEARN or self._vectorizer is None or self._tfidf_matrix is None:
            return self._fallback_search(query, candidates, top_k)

        # Compute TF-IDF similarity
        query_tokens = " ".join(_tokenize_cjk(query))
        try:
            query_vec = self._vectorizer.transform([query_tokens])
            candidate_matrix = self._tfidf_matrix[candidate_indices]
            similarities = cosine_similarity(query_vec, candidate_matrix).flatten()
        except Exception:
            return self._fallback_search(query, candidates, top_k)

        # Combine scores: similarity + decay + priority
        now = time.time()
        results = []
        for i, (entry, sim) in enumerate(zip(candidates, similarities)):
            if sim < _MIN_SIMILARITY:
                continue

            decay = _compute_decay_score(entry["created_at"], now)
            priority_boost = entry["priority"] * 0.05  # each priority point = +0.05

            final_score = sim * 0.6 + decay * 0.3 + priority_boost * 0.1
            final_score = min(1.0, final_score)

            results.append(ScoredResult(
                text=entry["text"],
                score=final_score,
                tags=entry["tags"],
                source=entry["source"],
                created_at=entry["created_at"],
                priority=entry["priority"],
            ))

        results.sort(key=lambda r: -r.score)
        return results[:top_k]

    def _fallback_search(self, query: str, candidates: list[dict],
                         top_k: int) -> list[ScoredResult]:
        """Substring fallback when TF-IDF unavailable."""
        query_lower = query.lower()
        now = time.time()
        results = []
        for entry in candidates:
            if query_lower and query_lower not in entry["text"].lower():
                continue
            decay = _compute_decay_score(entry["created_at"], now)
            score = 0.5 + entry["priority"] * 0.05
            results.append(ScoredResult(
                text=entry["text"],
                score=score * decay,
                tags=entry["tags"],
                source=entry["source"],
                created_at=entry["created_at"],
                priority=entry["priority"],
            ))
        results.sort(key=lambda r: -r.score)
        return results[:top_k]

    def get_stale_entries(self, max_age_days: int = 90) -> list[dict]:
        """Find entries older than max_age_days with low priority."""
        cutoff = time.time() - max_age_days * 86400
        return [
            e for e in self._entries
            if e["created_at"] < cutoff and e["priority"] <= 0
        ]

    def get_duplicate_candidates(self, similarity_threshold: float = 0.85) -> list[tuple[int, int, float]]:
        """Find pairs of entries that are very similar (potential duplicates).

        Returns list of (index_a, index_b, similarity_score).
        """
        if not _HAS_SKLEARN or not self._entries or len(self._entries) < 2:
            return []

        if self._dirty:
            self._rebuild_index()

        if self._vectorizer is None or self._tfidf_matrix is None:
            return []

        sim_matrix = cosine_similarity(self._tfidf_matrix)
        duplicates = []
        n = len(self._entries)
        for i in range(n):
            for j in range(i + 1, n):
                if sim_matrix[i][j] >= similarity_threshold:
                    duplicates.append((i, j, float(sim_matrix[i][j])))

        return duplicates
