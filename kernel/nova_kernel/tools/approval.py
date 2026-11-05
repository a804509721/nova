"""Dangerous command approval system.

Provides detection of dangerous commands, user confirmation workflows,
and per-session approval state management.

Dangerous patterns are organized in three tiers:
  - safe: No approval needed
  - confirm: User must approve once/session/always
  - dangerous: Always flagged, requires explicit approval
"""

from __future__ import annotations

import logging
import os
import re
import threading
import unicodedata
from enum import Enum
from typing import Optional

logger = logging.getLogger(__name__)


# =========================================================================
# Safety levels
# =========================================================================

class SafetyLevel(str, Enum):
    SAFE = "safe"
    CONFIRM = "confirm"
    DANGEROUS = "dangerous"


# =========================================================================
# Dangerous command patterns
# Each entry: (regex_pattern, description, safety_level)
# =========================================================================

DANGEROUS_PATTERNS: list[tuple[str, str, SafetyLevel]] = [
    # ── Filesystem destruction ──────────────────────────────────────────
    (r'\brm\s+-[^\s]*r', "recursive delete", SafetyLevel.DANGEROUS),
    (r'\brm\s+--recursive\b', "recursive delete (long flag)", SafetyLevel.DANGEROUS),
    (r'\brm\s+(-[^\s]*\s+)*\/\s*$', "delete root directory", SafetyLevel.DANGEROUS),
    (r'\brm\s+(-[^\s]*\s+)*\/\*', "delete root contents", SafetyLevel.DANGEROUS),
    (r'\brm\s+-[^\s]*f\s+/', "force delete absolute path", SafetyLevel.DANGEROUS),
    (r'\bchmod\s+(-[^\s]*\s+)*(777|666|o\+[rwx]*w|a\+[rwx]*w)\b',
     "world/other-writable permissions", SafetyLevel.CONFIRM),
    (r'\bchown\s+(-[^\s]*)?R\s+root', "recursive chown to root", SafetyLevel.DANGEROUS),
    (r'\bmkfs\b', "format filesystem", SafetyLevel.DANGEROUS),
    (r'\bdd\s+.*if=', "disk copy (dd)", SafetyLevel.DANGEROUS),
    (r'>\s*/dev/sd', "write to block device", SafetyLevel.DANGEROUS),
    (r'\bxargs\s+.*\brm\b', "xargs with rm", SafetyLevel.DANGEROUS),
    (r'\bfind\b.*-exec\s+(/\S*/)?rm\b', "find -exec rm", SafetyLevel.DANGEROUS),
    (r'\bfind\b.*-delete\b', "find -delete", SafetyLevel.CONFIRM),

    # ── SQL destruction ─────────────────────────────────────────────────
    (r'\bDROP\s+(TABLE|DATABASE)\b', "SQL DROP", SafetyLevel.DANGEROUS),
    (r'\bDELETE\s+FROM\b(?!.*\bWHERE\b)', "SQL DELETE without WHERE", SafetyLevel.DANGEROUS),
    (r'\bTRUNCATE\s+(TABLE)?\s*\w', "SQL TRUNCATE", SafetyLevel.DANGEROUS),

    # ── System modification ─────────────────────────────────────────────
    (r'>\s*/etc/', "overwrite system config", SafetyLevel.DANGEROUS),
    (r'\bsystemctl\s+(stop|disable|mask)\b', "stop/disable system service", SafetyLevel.CONFIRM),
    (r'\bkill\s+-9\s+-1\b', "kill all processes", SafetyLevel.DANGEROUS),
    (r'\bpkill\s+-9\b', "force kill processes", SafetyLevel.CONFIRM),
    (r':\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:', "fork bomb", SafetyLevel.DANGEROUS),

    # ── Remote code execution ───────────────────────────────────────────
    (r'\b(curl|wget)\b.*\|\s*(ba)?sh\b', "pipe remote content to shell", SafetyLevel.DANGEROUS),
    (r'\b(bash|sh|zsh|ksh)\s+<\s*<?\s*\(\s*(curl|wget)\b',
     "execute remote script via process substitution", SafetyLevel.DANGEROUS),
    (r'\b(python[23]?|perl|ruby|node)\s+-[ec]\s+',
     "script execution via -e/-c flag", SafetyLevel.CONFIRM),
    (r'\b(python[23]?|perl|ruby|node)\s+<<',
     "script execution via heredoc", SafetyLevel.CONFIRM),

    # ── Git destructive ─────────────────────────────────────────────────
    (r'\bgit\s+reset\s+--hard\b', "git reset --hard (destroys uncommitted changes)",
     SafetyLevel.DANGEROUS),
    (r'\bgit\s+push\b.*--force\b', "git force push (rewrites remote history)",
     SafetyLevel.DANGEROUS),
    (r'\bgit\s+push\b.*-[^\s]*f\b', "git force push short flag (rewrites remote history)",
     SafetyLevel.DANGEROUS),
    (r'\bgit\s+clean\s+-[^\s]*f', "git clean with force (deletes untracked files)",
     SafetyLevel.CONFIRM),
    (r'\bgit\s+branch\s+-D\b', "git branch force delete", SafetyLevel.CONFIRM),

    # ── Sensitive path writes ───────────────────────────────────────────
    (r'\b(cp|mv|install)\b.*\s/etc/', "copy/move file into /etc/", SafetyLevel.CONFIRM),
    (r'\bsed\s+-[^\s]*i.*\s/etc/', "in-place edit of system config", SafetyLevel.CONFIRM),
    (r'\btee\b.*\s/etc/', "overwrite system file via tee", SafetyLevel.CONFIRM),

    # ── Network/privilege ───────────────────────────────────────────────
    (r'\bchmod\s+\+x\b.*[;&|]+\s*\./',
     "chmod +x followed by immediate execution", SafetyLevel.CONFIRM),
]


# =========================================================================
# Git-specific approval patterns (for native git operations)
# =========================================================================

GIT_DANGEROUS_ACTIONS: dict[str, SafetyLevel] = {
    "push_force": SafetyLevel.DANGEROUS,
    "push": SafetyLevel.CONFIRM,
    "reset_hard": SafetyLevel.DANGEROUS,
    "reset": SafetyLevel.CONFIRM,
    "clean_force": SafetyLevel.DANGEROUS,
    "branch_delete_force": SafetyLevel.DANGEROUS,
    "stash_drop": SafetyLevel.CONFIRM,
    "checkout_force": SafetyLevel.CONFIRM,
    "rebase": SafetyLevel.CONFIRM,
    "merge_abort": SafetyLevel.CONFIRM,
}


# =========================================================================
# Detection
# =========================================================================

def _normalize_command(command: str) -> str:
    """Normalize command for safe pattern matching."""
    # Strip null bytes
    command = command.replace('\x00', '')
    # Normalize Unicode (fullwidth Latin, halfwidth Katakana, etc.)
    command = unicodedata.normalize('NFKC', command)
    return command


def detect_dangerous_command(
    command: str,
) -> tuple[bool, Optional[str], Optional[str], Optional[SafetyLevel]]:
    """Check if a command matches any dangerous patterns.

    Returns:
        (is_dangerous, pattern_key, description, safety_level)
        or (False, None, None, None)
    """
    normalized = _normalize_command(command).lower()
    for pattern, description, level in DANGEROUS_PATTERNS:
        if re.search(pattern, normalized, re.IGNORECASE | re.DOTALL):
            return (True, description, description, level)
    return (False, None, None, None)


def detect_git_dangerous(action: str, **kwargs) -> tuple[SafetyLevel, str]:
    """Check if a git action is dangerous.

    Args:
        action: Git action name (e.g., 'push', 'reset_hard')
        **kwargs: Context like force=True, branch='main'

    Returns:
        (safety_level, description)
    """
    level = GIT_DANGEROUS_ACTIONS.get(action, SafetyLevel.SAFE)
    descriptions = {
        "push_force": "Force push to remote (rewrites history)",
        "push": "Push to remote",
        "reset_hard": "Hard reset (destroys uncommitted changes)",
        "reset": "Reset HEAD",
        "clean_force": "Force clean (deletes untracked files)",
        "branch_delete_force": "Force delete branch",
        "stash_drop": "Drop stash entry",
        "checkout_force": "Force checkout (discards changes)",
        "rebase": "Rebase (may rewrite history)",
        "merge_abort": "Abort merge",
    }
    desc = descriptions.get(action, f"Git {action}")
    return level, desc


# =========================================================================
# Per-session approval state (thread-safe)
# =========================================================================

_lock = threading.Lock()
_session_approved: dict[str, set[str]] = {}
_permanent_approved: set[str] = set()


def approve_session(session_key: str, pattern_key: str) -> None:
    """Approve a pattern for this session only."""
    with _lock:
        _session_approved.setdefault(session_key, set()).add(pattern_key)


def approve_permanent(pattern_key: str) -> None:
    """Add a pattern to the permanent allowlist."""
    with _lock:
        _permanent_approved.add(pattern_key)


def load_permanent(patterns: set[str]) -> None:
    """Bulk-load permanent allowlist entries."""
    with _lock:
        _permanent_approved.update(patterns)


def is_approved(session_key: str, pattern_key: str) -> bool:
    """Check if a pattern is approved (session-scoped or permanent)."""
    with _lock:
        if pattern_key in _permanent_approved:
            return True
        session_approvals = _session_approved.get(session_key, set())
        return pattern_key in session_approvals


def clear_session(session_key: str) -> None:
    """Clear all approvals for a session."""
    with _lock:
        _session_approved.pop(session_key, None)


# =========================================================================
# Configurable rules
# =========================================================================

def get_rules_as_schema() -> list[dict]:
    """Export all rules as a list of dicts (for config UI)."""
    return [
        {"pattern": p, "description": d, "level": l.value}
        for p, d, l in DANGEROUS_PATTERNS
    ]
