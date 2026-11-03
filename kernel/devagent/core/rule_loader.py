"""Rule on-demand loading system — intelligent rule management for agent behavior.

Manages rules that guide agent behavior, loading them intelligently based on context.

Two-phase loading:
  Phase 1 (fixed): always-load rules (coding standards, safety rules) loaded at session start.
  Phase 2 (autonomous): agent can request additional rules based on context,
                         or auto-load when patterns match.

Features:
  - SQLite-backed persistent rule storage (RuleStore)
  - Context-aware rule matching (RuleMatcher)
  - Rule conflict detection
  - Rule learning from user corrections
  - Priority-based rule ordering (critical > high > medium > low)
  - Scope-based rule filtering (global / project / file_type)
  - Integration with PromptBuilder for system prompt injection
"""
from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import time
import uuid
from dataclasses import dataclass, field
from enum import IntEnum, Enum
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


# ======================================================================
# Enums
# ======================================================================


class RulePriority(IntEnum):
    """Rule priority levels — higher value = higher priority."""
    LOW = 0
    MEDIUM = 10
    HIGH = 20
    CRITICAL = 30


class RuleScope(str, Enum):
    """Scope determines where a rule applies."""
    GLOBAL = "global"           # applies everywhere
    PROJECT = "project"         # applies within a project
    FILE_TYPE = "file_type"     # applies to specific file types


# ======================================================================
# Rule Dataclass
# ======================================================================


@dataclass
class Rule:
    """A single behavioral rule for the agent.

    Attributes:
        id:             Unique identifier (auto-generated UUID if empty).
        name:           Human-readable rule name.
        category:       Logical grouping (e.g. "coding_standards", "safety", "git").
        trigger_pattern: Regex pattern that, when matched against context, triggers
                        auto-loading. Empty string means only loaded on demand.
        content:        The actual rule text injected into the system prompt.
        priority:       RulePriority value — higher means more important.
        scope:          Where this rule applies (global / project / file_type).
        auto_load:      If True, automatically loaded when trigger_pattern matches
                        context. If False, only loaded on explicit request.
        file_types:     For FILE_TYPE scope — list of file extensions (e.g. [".py"]).
        enabled:        Whether this rule is active.
        created_at:     Unix timestamp of creation.
        tags:           Additional tags for search and categorization.
        metadata:       Arbitrary metadata dict.
    """

    id: str = ""
    name: str = ""
    category: str = "general"
    trigger_pattern: str = ""
    content: str = ""
    priority: int = RulePriority.MEDIUM
    scope: str = RuleScope.GLOBAL.value
    auto_load: bool = False
    file_types: list[str] = field(default_factory=list)
    enabled: bool = True
    created_at: float = 0.0
    tags: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self):
        if not self.id:
            self.id = str(uuid.uuid4())
        if not self.created_at:
            self.created_at = time.time()

    def to_dict(self) -> dict[str, Any]:
        """Serialize rule to a dictionary."""
        return {
            "id": self.id,
            "name": self.name,
            "category": self.category,
            "trigger_pattern": self.trigger_pattern,
            "content": self.content,
            "priority": int(self.priority),
            "scope": self.scope,
            "auto_load": self.auto_load,
            "file_types": json.dumps(self.file_types),
            "enabled": self.enabled,
            "created_at": self.created_at,
            "tags": json.dumps(self.tags),
            "metadata": json.dumps(self.metadata),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Rule:
        """Deserialize a rule from a dictionary (DB row or raw dict)."""
        ft = data.get("file_types", "[]")
        if isinstance(ft, str):
            ft = json.loads(ft)
        tags = data.get("tags", "[]")
        if isinstance(tags, str):
            tags = json.loads(tags)
        meta = data.get("metadata", "{}")
        if isinstance(meta, str):
            meta = json.loads(meta)
        return cls(
            id=data.get("id", ""),
            name=data.get("name", ""),
            category=data.get("category", "general"),
            trigger_pattern=data.get("trigger_pattern", ""),
            content=data.get("content", ""),
            priority=int(data.get("priority", RulePriority.MEDIUM)),
            scope=data.get("scope", RuleScope.GLOBAL.value),
            auto_load=bool(data.get("auto_load", False)),
            file_types=ft,
            enabled=bool(data.get("enabled", True)),
            created_at=float(data.get("created_at", 0)),
            tags=tags,
            metadata=meta,
        )

    def matches_context(
        self,
        file_types: list[str] | None = None,
        task_type: str = "",
        recent_errors: list[str] | None = None,
    ) -> bool:
        """Check whether this rule's trigger_pattern matches the given context."""
        if not self.enabled:
            return False
        if not self.trigger_pattern:
            return False

        # Build context string for pattern matching
        ctx_parts: list[str] = []
        if file_types:
            ctx_parts.extend(file_types)
        if task_type:
            ctx_parts.append(task_type)
        if recent_errors:
            ctx_parts.extend(recent_errors)
        context_text = " ".join(ctx_parts)

        try:
            return bool(re.search(self.trigger_pattern, context_text, re.IGNORECASE))
        except re.error:
            return False


# ======================================================================
# Built-in Rules
# ======================================================================


def _builtin_coding_standards() -> list[Rule]:
    """Default coding standards rules."""
    return [
        Rule(
            id="builtin-pep8",
            name="PEP 8 Style Guide",
            category="coding_standards",
            trigger_pattern=r"\.py|python|Python",
            content=(
                "Follow PEP 8 style guidelines for Python code:\n"
                "- Use 4 spaces for indentation\n"
                "- Maximum line length of 88 characters (Black formatter default)\n"
                "- Use snake_case for functions and variables, CamelCase for classes\n"
                "- Add docstrings to all public functions and classes\n"
                "- Use type hints for function signatures"
            ),
            priority=RulePriority.HIGH,
            scope=RuleScope.FILE_TYPE.value,
            auto_load=True,
            file_types=[".py"],
            tags=["python", "style"],
        ),
        Rule(
            id="builtin-general-coding",
            name="General Coding Standards",
            category="coding_standards",
            trigger_pattern="",
            content=(
                "General coding standards:\n"
                "- Write clear, self-documenting code with meaningful names\n"
                "- Keep functions small and focused (single responsibility)\n"
                "- Handle errors explicitly — never silently swallow exceptions\n"
                "- Write tests for new functionality\n"
                "- Avoid code duplication (DRY principle)"
            ),
            priority=RulePriority.MEDIUM,
            scope=RuleScope.GLOBAL.value,
            auto_load=False,
            tags=["coding", "standards"],
        ),
        Rule(
            id="builtin-typescript-style",
            name="TypeScript Style Guide",
            category="coding_standards",
            trigger_pattern=r"\.ts|\.tsx|typescript|TypeScript",
            content=(
                "TypeScript coding standards:\n"
                "- Use strict mode (strict: true in tsconfig.json)\n"
                "- Prefer interfaces over type aliases for object shapes\n"
                "- Use const assertions where applicable\n"
                "- Avoid 'any' type — use 'unknown' if type is uncertain\n"
                "- Use optional chaining (?.) and nullish coalescing (??)"
            ),
            priority=RulePriority.HIGH,
            scope=RuleScope.FILE_TYPE.value,
            auto_load=True,
            file_types=[".ts", ".tsx"],
            tags=["typescript", "style"],
        ),
    ]


def _builtin_safety_rules() -> list[Rule]:
    """Default safety rules."""
    return [
        Rule(
            id="builtin-safety-core",
            name="Core Safety Rules",
            category="safety",
            trigger_pattern="",
            content=(
                "CRITICAL Safety Rules:\n"
                "- NEVER delete files without explicit user confirmation\n"
                "- NEVER execute destructive commands (rm -rf, DROP TABLE) without approval\n"
                "- NEVER commit or push code without user consent\n"
                "- NEVER expose secrets, API keys, or credentials in code or output\n"
                "- ALWAYS create backups before modifying critical files\n"
                "- Validate all user inputs before processing"
            ),
            priority=RulePriority.CRITICAL,
            scope=RuleScope.GLOBAL.value,
            auto_load=False,
            tags=["safety", "critical"],
        ),
        Rule(
            id="builtin-safety-secrets",
            name="Secret Handling",
            category="safety",
            trigger_pattern=r"secret|key|token|password|credential|api.key|\.env",
            content=(
                "When handling secrets and credentials:\n"
                "- Never hardcode secrets in source code\n"
                "- Use environment variables or a secrets manager\n"
                "- Ensure .env files are in .gitignore\n"
                "- Rotate exposed credentials immediately\n"
                "- Never log or print secret values"
            ),
            priority=RulePriority.CRITICAL,
            scope=RuleScope.GLOBAL.value,
            auto_load=True,
            tags=["safety", "secrets"],
        ),
    ]


def _builtin_git_rules() -> list[Rule]:
    """Default git convention rules."""
    return [
        Rule(
            id="builtin-git-conventions",
            name="Git Commit Conventions",
            category="git",
            trigger_pattern=r"git|commit|branch|merge|pull.request|PR",
            content=(
                "Git conventions:\n"
                "- Use Conventional Commits format: type(scope): description\n"
                "- Types: feat, fix, docs, style, refactor, test, chore\n"
                "- Keep commit messages under 72 characters\n"
                "- Write meaningful commit messages that explain 'why', not just 'what'\n"
                "- Use feature branches, never commit directly to main\n"
                "- Squash WIP commits before merging"
            ),
            priority=RulePriority.HIGH,
            scope=RuleScope.GLOBAL.value,
            auto_load=True,
            tags=["git", "conventions"],
        ),
        Rule(
            id="builtin-git-safety",
            name="Git Safety Rules",
            category="git",
            trigger_pattern=r"git push|git force|git reset|git rebase",
            content=(
                "Git safety:\n"
                "- NEVER force push to shared branches (main, develop)\n"
                "- NEVER rewrite published history without team agreement\n"
                "- Always review changes with 'git diff' before committing\n"
                "- Use 'git stash' instead of losing uncommitted work"
            ),
            priority=RulePriority.CRITICAL,
            scope=RuleScope.GLOBAL.value,
            auto_load=True,
            tags=["git", "safety"],
        ),
    ]


def get_builtin_rules() -> list[Rule]:
    """Return all built-in rules."""
    rules: list[Rule] = []
    rules.extend(_builtin_coding_standards())
    rules.extend(_builtin_safety_rules())
    rules.extend(_builtin_git_rules())
    return rules


# ======================================================================
# RuleStore — SQLite-backed persistent storage
# ======================================================================


class RuleStore:
    """SQLite-backed persistent rule storage with full CRUD operations.

    Args:
        db_path: Path to the SQLite database file. Uses in-memory DB if ":memory:".
    """

    def __init__(self, db_path: str = ":memory:"):
        self.db_path = db_path
        self._conn = sqlite3.connect(db_path)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA foreign_keys=ON")
        self._create_tables()

    def _create_tables(self) -> None:
        """Create the rules table if it doesn't exist."""
        self._conn.executescript("""
            CREATE TABLE IF NOT EXISTS rules (
                id              TEXT PRIMARY KEY,
                name            TEXT NOT NULL DEFAULT '',
                category        TEXT NOT NULL DEFAULT 'general',
                trigger_pattern TEXT NOT NULL DEFAULT '',
                content         TEXT NOT NULL DEFAULT '',
                priority        INTEGER NOT NULL DEFAULT 10,
                scope           TEXT NOT NULL DEFAULT 'global',
                auto_load       INTEGER NOT NULL DEFAULT 0,
                file_types      TEXT NOT NULL DEFAULT '[]',
                enabled         INTEGER NOT NULL DEFAULT 1,
                created_at      REAL NOT NULL DEFAULT 0,
                tags            TEXT NOT NULL DEFAULT '[]',
                metadata        TEXT NOT NULL DEFAULT '{}'
            );
            CREATE INDEX IF NOT EXISTS idx_rules_category ON rules(category);
            CREATE INDEX IF NOT EXISTS idx_rules_priority ON rules(priority DESC);
            CREATE INDEX IF NOT EXISTS idx_rules_scope ON rules(scope);
        """)
        self._conn.commit()

    def add(self, rule: Rule) -> Rule:
        """Insert or replace a rule in the database."""
        d = rule.to_dict()
        self._conn.execute(
            """INSERT OR REPLACE INTO rules
               (id, name, category, trigger_pattern, content, priority, scope,
                auto_load, file_types, enabled, created_at, tags, metadata)
               VALUES (:id, :name, :category, :trigger_pattern, :content, :priority,
                       :scope, :auto_load, :file_types, :enabled, :created_at, :tags, :metadata)""",
            d,
        )
        self._conn.commit()
        return rule

    def get(self, rule_id: str) -> Rule | None:
        """Retrieve a rule by ID."""
        cursor = self._conn.execute("SELECT * FROM rules WHERE id = ?", (rule_id,))
        row = cursor.fetchone()
        if row is None:
            return None
        return Rule.from_dict(dict(row))

    def update(self, rule: Rule) -> bool:
        """Update an existing rule. Returns True if a row was updated."""
        d = rule.to_dict()
        cursor = self._conn.execute(
            """UPDATE rules SET
               name=:name, category=:category, trigger_pattern=:trigger_pattern,
               content=:content, priority=:priority, scope=:scope, auto_load=:auto_load,
               file_types=:file_types, enabled=:enabled, created_at=:created_at,
               tags=:tags, metadata=:metadata
               WHERE id=:id""",
            d,
        )
        self._conn.commit()
        return cursor.rowcount > 0

    def delete(self, rule_id: str) -> bool:
        """Delete a rule by ID. Returns True if a row was deleted."""
        cursor = self._conn.execute("DELETE FROM rules WHERE id = ?", (rule_id,))
        self._conn.commit()
        return cursor.rowcount > 0

    def list_all(self, enabled_only: bool = False) -> list[Rule]:
        """List all rules, optionally filtering to enabled rules only."""
        if enabled_only:
            cursor = self._conn.execute(
                "SELECT * FROM rules WHERE enabled = 1 ORDER BY priority DESC, created_at ASC"
            )
        else:
            cursor = self._conn.execute(
                "SELECT * FROM rules ORDER BY priority DESC, created_at ASC"
            )
        return [Rule.from_dict(dict(row)) for row in cursor.fetchall()]

    def get_by_category(self, category: str, enabled_only: bool = True) -> list[Rule]:
        """Get rules filtered by category."""
        if enabled_only:
            cursor = self._conn.execute(
                "SELECT * FROM rules WHERE category = ? AND enabled = 1 ORDER BY priority DESC",
                (category,),
            )
        else:
            cursor = self._conn.execute(
                "SELECT * FROM rules WHERE category = ? ORDER BY priority DESC",
                (category,),
            )
        return [Rule.from_dict(dict(row)) for row in cursor.fetchall()]

    def get_by_scope(self, scope: str, enabled_only: bool = True) -> list[Rule]:
        """Get rules filtered by scope."""
        if enabled_only:
            cursor = self._conn.execute(
                "SELECT * FROM rules WHERE scope = ? AND enabled = 1 ORDER BY priority DESC",
                (scope,),
            )
        else:
            cursor = self._conn.execute(
                "SELECT * FROM rules WHERE scope = ? ORDER BY priority DESC",
                (scope,),
            )
        return [Rule.from_dict(dict(row)) for row in cursor.fetchall()]

    def get_auto_load_rules(self) -> list[Rule]:
        """Get all enabled rules with auto_load=True."""
        cursor = self._conn.execute(
            "SELECT * FROM rules WHERE auto_load = 1 AND enabled = 1 ORDER BY priority DESC"
        )
        return [Rule.from_dict(dict(row)) for row in cursor.fetchall()]

    def count(self) -> int:
        """Return total number of rules."""
        cursor = self._conn.execute("SELECT COUNT(*) FROM rules")
        return cursor.fetchone()[0]

    def clear(self) -> int:
        """Delete all rules. Returns count of deleted rules."""
        cursor = self._conn.execute("DELETE FROM rules")
        self._conn.commit()
        return cursor.rowcount

    def close(self) -> None:
        """Close the database connection."""
        self._conn.close()


# ======================================================================
# RuleConflictDetector
# ======================================================================


@dataclass
class RuleConflict:
    """Represents a conflict between two rules."""
    rule_a_id: str
    rule_a_name: str
    rule_b_id: str
    rule_b_name: str
    reason: str


class RuleConflictDetector:
    """Detects contradictions and conflicts between rules.

    Uses keyword-based heuristics to find rules that may contradict each other.
    """

    # Pairs of contradictory keyword patterns
    _CONTRADICTION_PAIRS: list[tuple[str, str]] = [
        ("always", "never"),
        ("must", "must not"),
        ("required", "forbidden"),
        ("enable", "disable"),
        ("allow", "disallow"),
        ("use", "do not use"),
        ("prefer", "avoid"),
        ("include", "exclude"),
    ]

    def detect(self, rules: list[Rule]) -> list[RuleConflict]:
        """Find conflicts among the given set of rules.

        Args:
            rules: List of Rule objects to check for conflicts.

        Returns:
            List of RuleConflict objects describing detected conflicts.
        """
        conflicts: list[RuleConflict] = []
        n = len(rules)
        for i in range(n):
            for j in range(i + 1, n):
                conflict = self._check_pair(rules[i], rules[j])
                if conflict:
                    conflicts.append(conflict)
        return conflicts

    def _check_pair(self, a: Rule, b: Rule) -> RuleConflict | None:
        """Check whether two rules might contradict each other."""
        # Only check rules in the same category (cross-category conflicts are rare)
        if a.category != b.category:
            return None

        content_a = a.content.lower()
        content_b = b.content.lower()

        for keyword_a, keyword_b in self._CONTRADICTION_PAIRS:
            # Check if one rule uses keyword_a and the other uses keyword_b
            a_has_a = keyword_a in content_a
            a_has_b = keyword_b in content_a
            b_has_a = keyword_a in content_b
            b_has_b = keyword_b in content_b

            if (a_has_a and b_has_b) or (a_has_b and b_has_a):
                return RuleConflict(
                    rule_a_id=a.id,
                    rule_a_name=a.name,
                    rule_b_id=b.id,
                    rule_b_name=b.name,
                    reason=(
                        f"Potential contradiction: '{a.name}' uses '{keyword_a}' "
                        f"while '{b.name}' uses '{keyword_b}' in the same category "
                        f"('{a.category}')"
                    ),
                )

        return None


# ======================================================================
# RuleLearner — auto-create rules from user corrections
# ======================================================================


class RuleLearner:
    """Learns new rules from user corrections and feedback.

    Recognizes patterns like:
      - "don't do X again"
      - "stop doing X"
      - "never use X"
      - "always do X instead of Y"
      - "please avoid X"
    """

    _CORRECTION_PATTERNS: list[tuple[str, str]] = [
        # (regex, template) — template uses {0} for the captured correction
        (
            r"(?:don'?t|do not|stop)\s+(.+?)(?:\s+again|\s+please|\.|!|$)",
            "AVOID: {0}",
        ),
        (
            r"never\s+(?:use|do|run|execute)\s+(.+?)(?:\.|!|$)",
            "NEVER do: {0}",
        ),
        (
            r"always\s+(?:use|do|run)\s+(.+?)(?:\s+instead|\.|!|$)",
            "ALWAYS do: {0}",
        ),
        (
            r"(?:please\s+)?avoid\s+(.+?)(?:\.|!|$)",
            "AVOID: {0}",
        ),
        (
            r"(?:next\s+time|from now on),?\s*(.+?)(?:\.|!|$)",
            "PREFERENCE: {0}",
        ),
    ]

    def learn_from_message(self, message: str) -> Rule | None:
        """Parse a user message for correction patterns and create a rule.

        Args:
            message: The user's message text.

        Returns:
            A new Rule if a correction pattern was detected, else None.
        """
        msg_lower = message.strip().lower()
        if not msg_lower:
            return None

        for pattern, template in self._CORRECTION_PATTERNS:
            match = re.search(pattern, msg_lower, re.IGNORECASE)
            if match:
                correction = match.group(1).strip()
                if len(correction) < 3 or len(correction) > 500:
                    continue

                rule_content = template.format(correction)
                return Rule(
                    name=f"Learned rule: {correction[:60]}",
                    category="learned",
                    trigger_pattern=re.escape(correction[:80]),
                    content=rule_content,
                    priority=RulePriority.HIGH,
                    scope=RuleScope.GLOBAL.value,
                    auto_load=True,
                    tags=["learned", "user-correction"],
                    metadata={"source_message": message[:500]},
                )

        return None


# ======================================================================
# RuleMatcher — context-aware rule selection
# ======================================================================


@dataclass
class MatchContext:
    """Context used for rule matching."""
    file_types: list[str] = field(default_factory=list)
    task_type: str = ""
    recent_errors: list[str] = field(default_factory=list)
    project_path: str = ""


class RuleMatcher:
    """Selects relevant rules based on current context.

    Operates in two phases:
      Phase 1 (fixed): Always-load rules — returned unconditionally.
      Phase 2 (autonomous): Auto-load rules whose trigger_pattern matches context.
    """

    def __init__(self, store: RuleStore):
        self.store = store

    def get_phase1_rules(self) -> list[Rule]:
        """Phase 1: Return rules that should always be loaded.

        These are global, enabled rules with high or critical priority
        and auto_load=False (they're mandatory, not context-triggered).
        """
        all_rules = self.store.list_all(enabled_only=True)
        phase1 = [
            r for r in all_rules
            if r.scope == RuleScope.GLOBAL.value
            and r.auto_load is False
            and r.priority >= RulePriority.HIGH
        ]
        return sorted(phase1, key=lambda r: -r.priority)

    def get_phase2_rules(self, context: MatchContext) -> list[Rule]:
        """Phase 2: Return auto-load rules whose trigger matches the context.

        Also handles FILE_TYPE scoped rules that match current file types.
        """
        all_rules = self.store.list_all(enabled_only=True)
        matched: list[Rule] = []

        for rule in all_rules:
            # Skip rules already in phase 1
            if rule.scope == RuleScope.GLOBAL.value and not rule.auto_load and rule.priority >= RulePriority.HIGH:
                continue

            # FILE_TYPE scope: check file type match
            if rule.scope == RuleScope.FILE_TYPE.value:
                if context.file_types and rule.file_types:
                    if any(ft in rule.file_types for ft in context.file_types):
                        matched.append(rule)
                        continue

            # Auto-load rules: check trigger pattern
            if rule.auto_load and rule.trigger_pattern:
                if rule.matches_context(
                    file_types=context.file_types,
                    task_type=context.task_type,
                    recent_errors=context.recent_errors,
                ):
                    matched.append(rule)
                    continue

            # PROJECT scope: include if project context matches
            if rule.scope == RuleScope.PROJECT.value and context.project_path:
                if rule.matches_context(
                    file_types=context.file_types,
                    task_type=context.task_type,
                    recent_errors=context.recent_errors,
                ):
                    matched.append(rule)

        return sorted(matched, key=lambda r: -r.priority)

    def get_all_relevant_rules(self, context: MatchContext) -> list[Rule]:
        """Get all rules relevant to the current context (phase 1 + phase 2)."""
        phase1 = self.get_phase1_rules()
        phase2 = self.get_phase2_rules(context)

        # Deduplicate by rule ID
        seen_ids: set[str] = set()
        combined: list[Rule] = []
        for rule in phase1 + phase2:
            if rule.id not in seen_ids:
                seen_ids.add(rule.id)
                combined.append(rule)

        return combined

    def request_rules(self, query: str) -> list[Rule]:
        """Explicitly request rules matching a search query.

        Used when the agent autonomously decides it needs more rules.
        """
        all_rules = self.store.list_all(enabled_only=True)
        query_lower = query.lower()
        results: list[Rule] = []

        for rule in all_rules:
            score = 0.0
            # Check name
            if query_lower in rule.name.lower():
                score += 3.0
            # Check category
            if query_lower in rule.category.lower():
                score += 2.0
            # Check content
            if query_lower in rule.content.lower():
                score += 1.0
            # Check tags
            for tag in rule.tags:
                if query_lower in tag.lower():
                    score += 2.0
                    break
            # Check trigger pattern
            if rule.trigger_pattern and query_lower in rule.trigger_pattern.lower():
                score += 1.5

            if score > 0:
                results.append(rule)

        return sorted(results, key=lambda r: -r.priority)


# ======================================================================
# RuleLoader — main orchestrator
# ======================================================================


class RuleLoader:
    """Main entry point for the rule loading system.

    Orchestrates rule storage, matching, conflict detection, and learning.
    Integrates with the prompt builder to inject rules into the system prompt.

    Args:
        db_path:    Path to the SQLite database for rule persistence.
        workspace:  Current workspace/project path.
        builtin:    Whether to seed built-in rules on first use.
    """

    def __init__(self, db_path: str = ":memory:", workspace: str = ".", builtin: bool = True):
        self.db_path = db_path
        self.workspace = workspace
        self.store = RuleStore(db_path)
        self.matcher = RuleMatcher(self.store)
        self.conflict_detector = RuleConflictDetector()
        self.learner = RuleLearner()

        # Phase 1 rules cached for this session
        self._phase1_rules: list[Rule] | None = None

        # Seed built-in rules if requested
        if builtin:
            self._seed_builtins()

    def _seed_builtins(self) -> None:
        """Insert built-in rules if they don't already exist."""
        for rule in get_builtin_rules():
            existing = self.store.get(rule.id)
            if existing is None:
                self.store.add(rule)

    # ------------------------------------------------------------------
    # Phase 1: Session-start fixed rules
    # ------------------------------------------------------------------

    def load_session_rules(self) -> list[Rule]:
        """Load Phase 1 rules (called once at session start).

        Returns:
            Sorted list of always-load rules.
        """
        self._phase1_rules = self.matcher.get_phase1_rules()
        logger.info("Loaded %d Phase 1 rules", len(self._phase1_rules))
        return self._phase1_rules

    # ------------------------------------------------------------------
    # Phase 2: Context-driven autonomous loading
    # ------------------------------------------------------------------

    def load_context_rules(self, context: MatchContext) -> list[Rule]:
        """Load Phase 2 rules based on the current context.

        Args:
            context: Current context (file types, task type, errors).

        Returns:
            Combined list of Phase 1 + Phase 2 rules, deduplicated and sorted.
        """
        if self._phase1_rules is None:
            self.load_session_rules()

        all_rules = self.matcher.get_all_relevant_rules(context)
        logger.info("Loaded %d total rules for context", len(all_rules))
        return all_rules

    def request_additional_rules(self, query: str) -> list[Rule]:
        """Agent requests additional rules by search query.

        Args:
            query: Search terms for finding relevant rules.

        Returns:
            List of matching rules.
        """
        results = self.matcher.request_rules(query)
        logger.info("Found %d rules matching query '%s'", len(results), query)
        return results

    # ------------------------------------------------------------------
    # Rule management (CRUD)
    # ------------------------------------------------------------------

    def add_rule(self, rule: Rule) -> Rule:
        """Add a new rule to the store."""
        return self.store.add(rule)

    def get_rule(self, rule_id: str) -> Rule | None:
        """Get a rule by ID."""
        return self.store.get(rule_id)

    def update_rule(self, rule: Rule) -> bool:
        """Update an existing rule."""
        return self.store.update(rule)

    def delete_rule(self, rule_id: str) -> bool:
        """Delete a rule by ID."""
        return self.store.delete(rule_id)

    def list_rules(self, enabled_only: bool = False) -> list[Rule]:
        """List all rules."""
        return self.store.list_all(enabled_only=enabled_only)

    # ------------------------------------------------------------------
    # Conflict detection
    # ------------------------------------------------------------------

    def check_conflicts(self, rules: list[Rule] | None = None) -> list[RuleConflict]:
        """Check for rule conflicts.

        Args:
            rules: Specific rules to check, or None to check all enabled rules.

        Returns:
            List of detected conflicts.
        """
        if rules is None:
            rules = self.store.list_all(enabled_only=True)
        return self.conflict_detector.detect(rules)

    # ------------------------------------------------------------------
    # Rule learning
    # ------------------------------------------------------------------

    def learn_from_message(self, message: str) -> Rule | None:
        """Try to learn a new rule from a user message.

        Args:
            message: User's message text.

        Returns:
            Newly created Rule if a correction was detected, else None.
        """
        rule = self.learner.learn_from_message(message)
        if rule:
            self.store.add(rule)
            logger.info("Learned new rule '%s' from user message", rule.name)
        return rule

    # ------------------------------------------------------------------
    # Prompt integration
    # ------------------------------------------------------------------

    def get_rules_for_prompt(self, context: MatchContext | None = None) -> str:
        """Get formatted rules text for injection into the system prompt.

        Args:
            context: If provided, returns context-aware rules. Otherwise returns
                     Phase 1 rules only.

        Returns:
            Formatted string suitable for prompt injection.
        """
        if context:
            rules = self.load_context_rules(context)
        else:
            if self._phase1_rules is None:
                self.load_session_rules()
            rules = self._phase1_rules or []

        if not rules:
            return ""

        lines: list[str] = ["## Active Rules\n"]
        by_category: dict[str, list[Rule]] = {}
        for rule in rules:
            by_category.setdefault(rule.category, []).append(rule)

        for category, cat_rules in sorted(by_category.items()):
            lines.append(f"### {category.replace('_', ' ').title()}")
            for rule in cat_rules:
                priority_label = RulePriority(rule.priority).name
                lines.append(f"[{priority_label}] {rule.content}")
            lines.append("")

        return "\n".join(lines).strip()

    # ------------------------------------------------------------------
    # Export / Import
    # ------------------------------------------------------------------

    def export_rules_json(self) -> str:
        """Export all rules as a JSON string."""
        rules = self.store.list_all()
        return json.dumps(
            [r.to_dict() for r in rules],
            ensure_ascii=False,
            indent=2,
        )

    def import_rules_json(self, json_str: str) -> int:
        """Import rules from a JSON string.

        Returns:
            Number of rules imported.
        """
        data = json.loads(json_str)
        if not isinstance(data, list):
            return 0
        count = 0
        for item in data:
            rule = Rule.from_dict(item)
            self.store.add(rule)
            count += 1
        return count

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    def stats(self) -> dict[str, Any]:
        """Return rule statistics."""
        all_rules = self.store.list_all()
        enabled = [r for r in all_rules if r.enabled]
        auto = [r for r in enabled if r.auto_load]
        by_category: dict[str, int] = {}
        by_scope: dict[str, int] = {}
        for r in enabled:
            by_category[r.category] = by_category.get(r.category, 0) + 1
            by_scope[r.scope] = by_scope.get(r.scope, 0) + 1

        return {
            "total_rules": len(all_rules),
            "enabled_rules": len(enabled),
            "auto_load_rules": len(auto),
            "by_category": by_category,
            "by_scope": by_scope,
        }

    # ------------------------------------------------------------------
    # Cleanup
    # ------------------------------------------------------------------

    def close(self) -> None:
        """Close the rule store database connection."""
        self.store.close()
