"""Smart Task Decomposition — automatic splitting of complex tasks.

Analyzes a task and breaks it into subtasks when:
  - Task has multiple independent parts (e.g., "do A and B and C")
  - Task is too complex for a single pass (e.g., "refactor entire codebase")
  - Task has clear sequential steps (e.g., "first analyze, then fix, then test")

Also provides result quality assessment for sub-agent outputs.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)

# Patterns that suggest multi-part tasks
_MULTI_TASK_PATTERNS = [
    # English
    (r"(?:do|make|create|build|fix|update|add|remove|delete)\s+.+?\s+(?:and|&,)\s+(?:do|make|create|build|fix|update|add|remove|delete)", "multi-action"),
    (r"step\s*\d+", "numbered-steps"),
    (r"(?:first|then|next|finally)\s+", "sequential"),
    (r"\d+\.\s+", "numbered-list"),
    # Chinese
    (r"(?:做|做|创建|构建|修复|更新|添加|删除).+?(?:和|，|,).+?(?:做|做|创建|构建|修复|更新|添加|删除)", "multi-action"),
    (r"(?:首先|然后|接下来|最后)\s+", "sequential"),
    (r"(?:第[一二三四五六七八九十]+步|[1-9]+[、.])\s+", "numbered-steps"),
]


@dataclass
class SubTask:
    """A decomposed subtask."""
    goal: str
    context: str = ""
    priority: int = 0  # higher = do first
    dependencies: list[int] = field(default_factory=list)  # indices of tasks this depends on
    estimated_complexity: str = "medium"  # low, medium, high


@dataclass
class DecompositionResult:
    """Result of task decomposition analysis."""
    should_decompose: bool
    subtasks: list[SubTask] = field(default_factory=list)
    reason: str = ""
    original_task: str = ""


@dataclass
class QualityAssessment:
    """Assessment of a sub-agent result."""
    score: float  # 0.0 - 1.0
    has_output: bool = False
    has_errors: bool = False
    completed_goal: bool = False
    suggestions: list[str] = field(default_factory=list)


def analyze_task(task: str, context: str = "") -> DecompositionResult:
    """Analyze a task and determine if it should be decomposed.

    Returns DecompositionResult with subtasks if decomposition is beneficial.
    """
    task_lower = task.lower()

    # Check for multi-task indicators
    multi_task_score = 0
    for pattern, pattern_type in _MULTI_TASK_PATTERNS:
        if re.search(pattern, task_lower):
            multi_task_score += 1

    # Check task length (very long tasks are often complex)
    word_count = len(task.split())
    if word_count > 50:
        multi_task_score += 1

    # Check for conjunctions suggesting independent parts
    conjunctions = [" and ", " & ", " plus ", " also ", " 以及 ", " 并且 ", " 同时 "]
    conjunction_count = sum(task_lower.count(c) for c in conjunctions)
    if conjunction_count >= 2:
        multi_task_score += 1

    # Decision: decompose if score >= 2
    if multi_task_score < 2:
        return DecompositionResult(
            should_decompose=False,
            reason="Task appears to be a single coherent action",
            original_task=task,
        )

    # Try to split into subtasks
    subtasks = _split_into_subtasks(task)

    if len(subtasks) < 2:
        return DecompositionResult(
            should_decompose=False,
            reason="Could not identify clear subtask boundaries",
            original_task=task,
        )

    return DecompositionResult(
        should_decompose=True,
        subtasks=subtasks,
        reason=f"Detected {len(subtasks)} independent/sequential subtasks",
        original_task=task,
    )


def _split_into_subtasks(task: str) -> list[SubTask]:
    """Split a task into subtasks using heuristics."""
    subtasks = []

    # Try splitting by numbered lists (1. xxx 2. xxx)
    numbered = re.split(r'\d+[.、)]\s*', task)
    numbered = [s.strip() for s in numbered if s.strip()]
    if len(numbered) >= 2:
        for i, part in enumerate(numbered):
            subtasks.append(SubTask(
                goal=part,
                priority=len(numbered) - i,  # first items have higher priority
                dependencies=[i - 1] if i > 0 else [],
            ))
        return subtasks

    # Try splitting by "and" / conjunctions
    parts = re.split(r'\s+(?:and|&|plus|also|以及|并且|同时)\s+', task, flags=re.IGNORECASE)
    parts = [p.strip() for p in parts if p.strip() and len(p) > 10]
    if len(parts) >= 2:
        for i, part in enumerate(parts):
            subtasks.append(SubTask(
                goal=part,
                priority=0,  # all equal priority
            ))
        return subtasks

    # Try splitting by sequential markers
    sequential = re.split(r'\s+(?:first|then|next|finally|首先|然后|接下来|最后)\s*', task, flags=re.IGNORECASE)
    sequential = [s.strip() for s in sequential if s.strip() and len(s) > 10]
    if len(sequential) >= 2:
        for i, part in enumerate(sequential):
            subtasks.append(SubTask(
                goal=part,
                priority=len(sequential) - i,
                dependencies=[i - 1] if i > 0 else [],  # sequential dependency
            ))
        return subtasks

    return subtasks


def assess_result(result) -> QualityAssessment:
    """Assess the quality of a sub-agent result.

    Checks:
    - Did it produce output?
    - Were there errors?
    - Does the output seem complete?
    """
    score = 0.5  # baseline
    has_output = bool(result.summary and len(result.summary) > 10)
    has_errors = bool(result.error)

    if has_output:
        score += 0.2
    if has_errors:
        score -= 0.3
    if result.success:
        score += 0.2
    if result.elapsed_seconds < 5:
        score += 0.1  # fast completion is good

    # Check if summary looks truncated
    if has_output and result.summary.endswith("..."):
        score -= 0.1

    suggestions = []
    if has_errors:
        suggestions.append(f"Task had errors: {result.error}")
    if not has_output:
        suggestions.append("No meaningful output produced")
    if result.elapsed_seconds > 240:
        suggestions.append("Task took very long — consider splitting further")

    return QualityAssessment(
        score=max(0.0, min(1.0, score)),
        has_output=has_output,
        has_errors=has_errors,
        completed_goal=result.success,
        suggestions=suggestions,
    )
