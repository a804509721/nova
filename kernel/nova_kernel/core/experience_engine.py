"""ExperienceEngine — cross-session experience recording and retrieval.

Learns from every interaction:
1. Records task outcomes (success/failure, approach used, time taken)
2. Retrieves similar past experiences for new tasks
3. Analyzes failure patterns to avoid repeating mistakes
4. Consolidates experiences into reusable patterns

Uses SQLite for persistence (separate from session store).
Pure Python, no ML dependencies — uses TF-IDF-like keyword matching.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import time
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)


# ======================================================================
# Experience types
# ======================================================================

@dataclass
class Experience:
    """A single recorded experience."""
    id: str = ""
    task_summary: str = ""
    task_category: str = ""
    approach: str = ""
    outcome: str = "success"  # "success" | "failure" | "partial"
    error_message: str = ""
    fix_applied: str = ""
    tools_used: list[str] = field(default_factory=list)
    files_involved: list[str] = field(default_factory=list)
    duration_ms: float = 0.0
    model_used: str = ""
    tokens_used: int = 0
    tags: list[str] = field(default_factory=list)
    created_at: float = 0.0
    similarity: float = 0.0  # computed at query time
    weight: float = 1.0  # success increases, failure decreases
    usage_count: int = 0  # how many times this experience was retrieved

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["created_at_iso"] = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(self.created_at))
        return d


@dataclass
class FailurePattern:
    """A recurring failure pattern."""
    pattern: str  # regex or keyword
    count: int = 0
    common_fix: str = ""
    last_seen: float = 0.0
    examples: list[str] = field(default_factory=list)


@dataclass
class ConsolidatedPattern:
    """A reusable pattern consolidated from multiple experiences."""
    name: str
    description: str
    steps: list[str] = field(default_factory=list)
    success_rate: float = 0.0
    usage_count: int = 0
    tags: list[str] = field(default_factory=list)


# ======================================================================
# Keyword extraction (simple TF-IDF-like)
# ======================================================================

# Stopwords to ignore
_STOPWORDS = frozenset(
    "the a an is are was were be been being have has had do does did "
    "will would shall should may might can could this that these those "
    "i me my we our you your he she it they them their his her its "
    "and or but not if then else when while for at by to in on of with "
    "from into about between through after before above below up down "
    "out off over under again further once here there all each every "
    "both few more most other some such no nor too very just don doesn "
    "didn won isn aren wasn weren".split()
)

_CODE_TOKENS = re.compile(r'\b[a-zA-Z_]\w{2,}\b')
_CAMEL_SPLIT = re.compile(r'(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])')


def extract_keywords(text: str, max_keywords: int = 20) -> list[str]:
    """Extract meaningful keywords from text (ASCII words + CJK).

    以前的实现用 `\\b[a-zA-Z_]\\w{2,}\\b`，只能提出 ASCII 词：纯中文任务的
    关键词列表恒为空，于是"相似历史经验检索"这个卖点从未真正生效过。
    这里复用 semantic_memory 的 CJK 分词（不另造一套），单字保留。
    """
    from .semantic_memory import _tokenize_cjk

    # Split camelCase and snake_case
    text = _CAMEL_SPLIT.sub(" ", text)
    text = text.replace("_", " ")

    freq: dict[str, int] = {}
    for raw in _tokenize_cjk(text.lower()):
        t = raw.strip()
        if not t or t in _STOPWORDS:
            continue
        # ASCII 碎片（a / of / in）丢掉；中文单字信息密度高，保留
        if ord(t[0]) <= 0x2E80 and len(t) <= 2:
            continue
        freq[t] = freq.get(t, 0) + 1

    # Sort by frequency, take top N
    sorted_tokens = sorted(freq.items(), key=lambda x: x[1], reverse=True)
    return [t for t, _ in sorted_tokens[:max_keywords]]


def compute_similarity(keywords1: list[str], keywords2: list[str]) -> float:
    """Compute Jaccard similarity between keyword sets."""
    set1 = set(keywords1)
    set2 = set(keywords2)
    if not set1 or not set2:
        return 0.0
    intersection = set1 & set2
    union = set1 | set2
    return len(intersection) / len(union)


# ======================================================================
# ExperienceEngine
# ======================================================================

class ExperienceEngine:
    """Cross-session experience recording and retrieval.

    Usage:
        engine = ExperienceEngine("~/.nova/experiences.db")
        engine.record(task_summary="fix import error in utils.py", outcome="success", ...)
        similar = engine.retrieve_similar("import error in helper module")
    """

    def __init__(self, db_path: str | None = None):
        self._db_path = db_path or os.path.expanduser("~/.nova/experiences.db")
        os.makedirs(os.path.dirname(self._db_path), exist_ok=True)
        self._conn = sqlite3.connect(self._db_path)
        self._conn.row_factory = sqlite3.Row
        self._init_db()
        self._cache: dict[str, list[str]] = {}  # id -> keywords cache

    def _init_db(self) -> None:
        """Create tables if they don't exist."""
        self._conn.executescript("""
            CREATE TABLE IF NOT EXISTS experiences (
                id TEXT PRIMARY KEY,
                task_summary TEXT NOT NULL,
                task_category TEXT DEFAULT '',
                approach TEXT DEFAULT '',
                outcome TEXT DEFAULT 'success',
                error_message TEXT DEFAULT '',
                fix_applied TEXT DEFAULT '',
                tools_used TEXT DEFAULT '[]',
                files_involved TEXT DEFAULT '[]',
                duration_ms REAL DEFAULT 0,
                model_used TEXT DEFAULT '',
                tokens_used INTEGER DEFAULT 0,
                tags TEXT DEFAULT '[]',
                keywords TEXT DEFAULT '',
                created_at REAL NOT NULL,
                weight REAL DEFAULT 1.0,
                usage_count INTEGER DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_exp_category ON experiences(task_category);
            CREATE INDEX IF NOT EXISTS idx_exp_outcome ON experiences(outcome);
            CREATE INDEX IF NOT EXISTS idx_exp_created ON experiences(created_at DESC);

            CREATE TABLE IF NOT EXISTS failure_patterns (
                pattern TEXT PRIMARY KEY,
                count INTEGER DEFAULT 0,
                common_fix TEXT DEFAULT '',
                last_seen REAL DEFAULT 0,
                examples TEXT DEFAULT '[]'
            );

            CREATE TABLE IF NOT EXISTS consolidated_patterns (
                name TEXT PRIMARY KEY,
                description TEXT DEFAULT '',
                steps TEXT DEFAULT '[]',
                success_rate REAL DEFAULT 0,
                usage_count INTEGER DEFAULT 0,
                tags TEXT DEFAULT '[]',
                created_at REAL DEFAULT 0,
                updated_at REAL DEFAULT 0
            );
        """)
        self._conn.commit()

    def record(
        self,
        task_summary: str,
        outcome: str = "success",
        task_category: str = "",
        approach: str = "",
        error_message: str = "",
        fix_applied: str = "",
        tools_used: list[str] | None = None,
        files_involved: list[str] | None = None,
        duration_ms: float = 0.0,
        model_used: str = "",
        tokens_used: int = 0,
        tags: list[str] | None = None,
    ) -> str:
        """Record a new experience. Returns experience ID."""
        exp_id = hashlib.md5(
            f"{task_summary}:{time.time()}".encode()
        ).hexdigest()[:12]

        keywords = extract_keywords(task_summary + " " + approach + " " + error_message)
        now = time.time()

        self._conn.execute(
            """INSERT INTO experiences
               (id, task_summary, task_category, approach, outcome,
                error_message, fix_applied, tools_used, files_involved,
                duration_ms, model_used, tokens_used, tags, keywords, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                exp_id, task_summary, task_category, approach, outcome,
                error_message, fix_applied,
                json.dumps(tools_used or []),
                json.dumps(files_involved or []),
                duration_ms, model_used, tokens_used,
                json.dumps(tags or []),
                " ".join(keywords),
                now,
            ),
        )
        self._conn.commit()
        self._cache[exp_id] = keywords

        # Update failure patterns if this was a failure
        if outcome == "failure" and error_message:
            self._update_failure_pattern(error_message, fix_applied, task_summary)

        logger.debug("ExperienceEngine: recorded %s (outcome=%s)", exp_id, outcome)
        return exp_id

    def retrieve_similar(
        self,
        task: str,
        limit: int = 5,
        category: str | None = None,
        outcome_filter: str | None = None,
    ) -> list[Experience]:
        """Retrieve experiences similar to the given task."""
        task_keywords = extract_keywords(task)

        # Build query
        conditions = []
        params: list[Any] = []
        if category:
            conditions.append("task_category = ?")
            params.append(category)
        if outcome_filter:
            conditions.append("outcome = ?")
            params.append(outcome_filter)

        where = "WHERE " + " AND ".join(conditions) if conditions else ""

        rows = self._conn.execute(
            f"SELECT * FROM experiences {where} ORDER BY created_at DESC LIMIT 500",
            params,
        ).fetchall()

        # Compute similarities
        results: list[Experience] = []
        for row in rows:
            exp = self._row_to_experience(row)
            exp_keywords = row["keywords"].split() if row["keywords"] else []
            exp.similarity = compute_similarity(task_keywords, exp_keywords)
            if exp.similarity > 0:
                results.append(exp)

        # Sort by weighted similarity (weight * similarity)
        results.sort(key=lambda e: e.weight * e.similarity, reverse=True)
        
        # Increment usage count for retrieved experiences
        for exp in results[:limit]:
            self.increment_usage(exp.id)
        
        return results[:limit]

    def update_weight(self, experience_id: str, outcome: str) -> None:
        """Update experience weight based on outcome.
        
        Success: weight += 0.1 (cap at 5.0)
        Failure: weight -= 0.2 (floor at 0.1)
        This creates a feedback loop: successful patterns get stronger.
        """
        row = self._conn.execute(
            "SELECT weight FROM experiences WHERE id = ?", (experience_id,)
        ).fetchone()
        if not row:
            return
        
        current_weight = row["weight"] or 1.0
        if outcome == "success":
            new_weight = min(5.0, current_weight + 0.1)
        elif outcome == "failure":
            new_weight = max(0.1, current_weight - 0.2)
        else:
            new_weight = current_weight  # partial: no change
        
        self._conn.execute(
            "UPDATE experiences SET weight = ? WHERE id = ?",
            (new_weight, experience_id),
        )
        self._conn.commit()
        logger.debug("Updated experience %s weight: %.2f -> %.2f (outcome=%s)",
                     experience_id, current_weight, new_weight, outcome)

    def increment_usage(self, experience_id: str) -> None:
        """Increment usage count when experience is retrieved."""
        self._conn.execute(
            "UPDATE experiences SET usage_count = usage_count + 1 WHERE id = ?",
            (experience_id,),
        )
        self._conn.commit()

    def get_top_experiences(self, limit: int = 10) -> list[Experience]:
        """Get top experiences by weight (most successful patterns)."""
        rows = self._conn.execute(
            "SELECT * FROM experiences ORDER BY weight DESC LIMIT ?",
            (limit,),
        ).fetchall()
        return [self._row_to_experience(row) for row in rows]

    def get_learning_summary(self) -> dict[str, Any]:
        """Get a summary of what the agent has learned."""
        top = self.get_top_experiences(5)
        failures = self.get_failure_patterns(3)
        
        return {
            "top_patterns": [
                {"task": e.task_summary, "weight": e.weight, "used": e.usage_count}
                for e in top
            ],
            "failure_patterns": [
                {"pattern": fp.pattern, "count": fp.count, "fix": fp.common_fix}
                for fp in failures
            ],
            "total_experiences": self.get_stats()["total_experiences"],
        }

    def get_failure_patterns(self, limit: int = 10) -> list[FailurePattern]:
        """Get recurring failure patterns."""
        rows = self._conn.execute(
            "SELECT * FROM failure_patterns ORDER BY count DESC LIMIT ?",
            (limit,),
        ).fetchall()

        patterns = []
        for row in rows:
            patterns.append(FailurePattern(
                pattern=row["pattern"],
                count=row["count"],
                common_fix=row["common_fix"],
                last_seen=row["last_seen"],
                examples=json.loads(row["examples"]),
            ))
        return patterns

    def get_stats(self) -> dict[str, Any]:
        """Get experience statistics."""
        total = self._conn.execute("SELECT COUNT(*) FROM experiences").fetchone()[0]
        success = self._conn.execute(
            "SELECT COUNT(*) FROM experiences WHERE outcome = 'success'"
        ).fetchone()[0]
        failure = self._conn.execute(
            "SELECT COUNT(*) FROM experiences WHERE outcome = 'failure'"
        ).fetchone()[0]

        categories = self._conn.execute(
            "SELECT task_category, COUNT(*) as cnt FROM experiences "
            "WHERE task_category != '' GROUP BY task_category ORDER BY cnt DESC LIMIT 10"
        ).fetchall()

        return {
            "total_experiences": total,
            "success_count": success,
            "failure_count": failure,
            "success_rate": round(success / total, 3) if total > 0 else 0,
            "top_categories": {row["task_category"]: row["cnt"] for row in categories},
            "failure_patterns": len(self.get_failure_patterns()),
        }

    def get_experience_context(self, task: str, max_length: int = 2000) -> str:
        """Get a text summary of relevant past experiences for prompt injection.

        This is what gets injected into the system prompt to give the agent
        memory of past successes and failures.
        """
        similar = self.retrieve_similar(task, limit=3)
        failures = self.get_failure_patterns(limit=3)

        if not similar and not failures:
            return ""

        parts = ["## Relevant Past Experiences\n"]

        for exp in similar:
            if exp.similarity < 0.1:
                continue
            status = "✓" if exp.outcome == "success" else "✗"
            parts.append(f"- {status} **{exp.task_summary}** (similarity: {exp.similarity:.0%})")
            if exp.approach:
                parts.append(f"  Approach: {exp.approach[:200]}")
            if exp.fix_applied:
                parts.append(f"  Fix: {exp.fix_applied[:200]}")

        if failures:
            parts.append("\n## Known Failure Patterns to Avoid\n")
            for fp in failures:
                parts.append(f"- **{fp.pattern[:100]}** (seen {fp.count}x)")
                if fp.common_fix:
                    parts.append(f"  Fix: {fp.common_fix[:200]}")

        result = "\n".join(parts)
        return result[:max_length]

    def close(self) -> None:
        """Close database connection."""
        self._conn.close()

    # ------------------------------------------------------------------
    # Internal
    # ------------------------------------------------------------------

    def _row_to_experience(self, row: sqlite3.Row) -> Experience:
        """Convert a database row to Experience."""
        return Experience(
            id=row["id"],
            task_summary=row["task_summary"],
            task_category=row["task_category"],
            approach=row["approach"],
            outcome=row["outcome"],
            error_message=row["error_message"],
            fix_applied=row["fix_applied"],
            tools_used=json.loads(row["tools_used"]),
            files_involved=json.loads(row["files_involved"]),
            duration_ms=row["duration_ms"],
            model_used=row["model_used"],
            tokens_used=row["tokens_used"],
            tags=json.loads(row["tags"]),
            created_at=row["created_at"],
            weight=row["weight"] if row["weight"] else 1.0,
            usage_count=row["usage_count"] if row["usage_count"] else 0,
        )

    def _update_failure_pattern(
        self,
        error_message: str,
        fix_applied: str,
        context: str,
    ) -> None:
        """Update or create a failure pattern."""
        # Normalize error: extract the key part
        pattern = self._extract_error_pattern(error_message)
        if not pattern:
            return

        now = time.time()
        existing = self._conn.execute(
            "SELECT * FROM failure_patterns WHERE pattern = ?",
            (pattern,),
        ).fetchone()

        if existing:
            examples = json.loads(existing["examples"])
            if len(examples) < 5:
                examples.append(context[:200])
            self._conn.execute(
                """UPDATE failure_patterns
                   SET count = count + 1, last_seen = ?,
                       common_fix = CASE WHEN ? != '' THEN ? ELSE common_fix END,
                       examples = ?
                   WHERE pattern = ?""",
                (now, fix_applied, fix_applied, json.dumps(examples), pattern),
            )
        else:
            self._conn.execute(
                """INSERT INTO failure_patterns (pattern, count, common_fix, last_seen, examples)
                   VALUES (?, 1, ?, ?, ?)""",
                (pattern, fix_applied, now, json.dumps([context[:200]])),
            )
        self._conn.commit()

    @staticmethod
    def _extract_error_pattern(error: str) -> str:
        """Extract a normalized error pattern for grouping."""
        # Take first line of error
        first_line = error.strip().split("\n")[0][:200]
        # Remove file paths and line numbers for grouping
        normalized = re.sub(r'File ".*?"', 'File "?"', first_line)
        normalized = re.sub(r'line \d+', 'line N', normalized)
        return normalized.strip()
