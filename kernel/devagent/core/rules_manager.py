"""Rules Manager — multi-source, AI-selected, evolving rule system.

Builds on top of rule_loader.py (RuleStore, Rule, RuleMatcher) to add:
  1. Multi-source file loading (global dir, project dir, central Git repo)
  2. AI-powered rule selection (LLM picks most relevant rules for a task)
  3. Background Git sync for central rules repository
  4. Rule evolution: reflections become rules, rules get refined

This is the "基因进化" system — rules are living DNA that evolves with use.

Directory structure:
  ~/.devagent/rules/           — global rules (markdown files)
  .devagent/rules/             — project rules (markdown files)
  ~/.devagent/rules_central/   — central repo (Git clone, shared rules)

Each .md file is one rule. Filename = rule name. Frontmatter for metadata:
  ---
  category: coding_standards
  priority: high
  scope: global
  auto_load: true
  trigger_pattern: "\\.py|python"
  tags: [python, style]
  ---
  Rule content here...
"""
from __future__ import annotations

import logging
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import yaml

from devagent.core.interfaces import Provider, Message, Role, AgentConfig
from devagent.core.rule_loader import (
    Rule, RuleStore, RuleLoader, RulePriority, RuleScope, MatchContext,
)

logger = logging.getLogger(__name__)

# Max rules to inject into prompt (token budget)
_MAX_RULES_FOR_PROMPT = 5

# Git sync interval (seconds)
_GIT_SYNC_INTERVAL = 86400  # 24 hours

# Central rules repo URL (configurable)
_DEFAULT_CENTRAL_REPO = ""


class RulesManager:
    """Multi-source, AI-selected, evolving rule system.

    The brain of rule evolution. Loads rules from files, selects the most
    relevant ones using LLM, and evolves rules from task reflections.
    """

    def __init__(
        self,
        provider: Provider | None = None,
        workspace: str = ".",
        central_repo: str = "",
        db_path: str = ":memory:",
    ):
        self.provider = provider
        self.workspace = workspace
        self.central_repo = central_repo or _DEFAULT_CENTRAL_REPO

        # Underlying rule infrastructure
        self._loader = RuleLoader(db_path=db_path, workspace=workspace, builtin=True)

        # File-based rule sources
        self._global_rules_dir = Path(os.path.expanduser("~/.devagent/rules"))
        self._project_rules_dir = Path(os.path.join(workspace, ".devagent/rules"))
        self._central_dir = Path(os.path.expanduser("~/.devagent/rules_central"))

        # Ensure directories exist
        self._global_rules_dir.mkdir(parents=True, exist_ok=True)
        self._project_rules_dir.mkdir(parents=True, exist_ok=True)

        # Track loaded file rules
        self._file_rules: list[Rule] = []
        self._rules_loaded_at: float = 0.0

        # Git sync thread
        self._sync_thread: threading.Thread | None = None
        self._stop_sync = threading.Event()

    # ------------------------------------------------------------------
    # Initialization
    # ------------------------------------------------------------------

    def initialize(self) -> None:
        """Load rules from all sources. Call once at session start."""
        # Load from file directories
        self._file_rules = []
        self._file_rules.extend(self._load_rules_from_dir(self._global_rules_dir, "global"))
        self._file_rules.extend(self._load_rules_from_dir(self._project_rules_dir, "project"))
        if self._central_dir.exists():
            self._file_rules.extend(self._load_rules_from_dir(self._central_dir, "central"))

        # Register file rules into the store
        for rule in self._file_rules:
            self._loader.add_rule(rule)

        # Load built-in + file rules as session rules
        self._loader.load_session_rules()

        self._rules_loaded_at = time.time()
        logger.info(
            "RulesManager initialized: %d file rules, %d total in store",
            len(self._file_rules), self._loader.store.count(),
        )

        # Start background Git sync if central repo is configured
        if self.central_repo:
            self._start_git_sync()

    # ------------------------------------------------------------------
    # Multi-source file loading
    # ------------------------------------------------------------------

    def _load_rules_from_dir(self, directory: Path, source: str) -> list[Rule]:
        """Load all .md rule files from a directory."""
        rules: list[Rule] = []
        if not directory.exists():
            return rules

        for md_file in sorted(directory.glob("*.md")):
            try:
                rule = self._parse_rule_file(md_file, source)
                if rule:
                    rules.append(rule)
            except Exception as e:
                logger.warning("Failed to parse rule file %s: %s", md_file, e)

        logger.info("Loaded %d rules from %s (%s)", len(rules), directory, source)
        return rules

    def _parse_rule_file(self, path: Path, source: str) -> Rule | None:
        """Parse a markdown rule file with optional YAML frontmatter."""
        content = path.read_text(encoding="utf-8").strip()
        if not content:
            return None

        # Parse frontmatter
        category = "general"
        priority = "medium"
        scope = source if source in ("global", "project") else "global"
        auto_load = False
        trigger_pattern = ""
        tags: list[str] = []

        fm_match = re.match(r"^---\s*\n(.*?)\n---\s*\n(.*)", content, re.DOTALL)
        if fm_match:
            try:
                meta = yaml.safe_load(fm_match.group(1)) or {}
                category = meta.get("category", category)
                priority = meta.get("priority", priority)
                scope = meta.get("scope", scope)
                auto_load = bool(meta.get("auto_load", auto_load))
                trigger_pattern = meta.get("trigger_pattern", trigger_pattern)
                tags = meta.get("tags", tags) or []
                content = fm_match.group(2).strip()
            except Exception:
                pass  # Use defaults if frontmatter parse fails

        # Map priority string to int
        priority_map = {
            "low": RulePriority.LOW,
            "medium": RulePriority.MEDIUM,
            "high": RulePriority.HIGH,
            "critical": RulePriority.CRITICAL,
        }
        priority_int = priority_map.get(priority.lower(), RulePriority.MEDIUM)

        # Generate ID from filename
        rule_id = f"file-{source}-{path.stem}"

        return Rule(
            id=rule_id,
            name=path.stem.replace("-", " ").replace("_", " ").title(),
            category=category,
            trigger_pattern=trigger_pattern,
            content=content,
            priority=priority_int,
            scope=scope,
            auto_load=auto_load,
            tags=tags,
            metadata={"source": source, "file": str(path)},
        )

    # ------------------------------------------------------------------
    # AI-powered rule selection (核心：用 LLM 选规则)
    # ------------------------------------------------------------------

    async def select_rules_for_task(self, task: str, max_rules: int = _MAX_RULES_FOR_PROMPT) -> list[Rule]:
        """Use LLM to select the most relevant rules for a given task.

        This is what makes the rule system "intelligent" — instead of
        just regex matching, the LLM understands semantic relevance.

        Args:
            task: The user's task description or recent conversation.
            max_rules: Maximum number of rules to select.

        Returns:
            List of most relevant rules, sorted by relevance.
        """
        # Get all available rules
        all_rules = self._loader.list_rules(enabled_only=True)
        if not all_rules:
            return []

        # If no provider, fall back to regex matching
        if not self.provider:
            return self._fallback_select(task, all_rules, max_rules)

        # Build rule index for LLM
        rule_index: list[str] = []
        for i, rule in enumerate(all_rules):
            tags_str = ", ".join(rule.tags) if rule.tags else ""
            rule_index.append(
                f"[{i}] {rule.name} ({rule.category}, priority={RulePriority(rule.priority).name}"
                f"{', tags=[' + tags_str + ']' if tags_str else ''})"
            )

        prompt = f"""You are selecting rules for an AI coding assistant.

TASK: {task}

AVAILABLE RULES:
{chr(10).join(rule_index)}

Select the {max_rules} most relevant rules for this task.
Consider: What coding standards apply? What safety concerns exist? What domain knowledge is needed?

Output ONLY a JSON array of rule indices, e.g.: [0, 3, 7]
If no rules are relevant, output: []"""

        try:
            config = AgentConfig(model="", max_tokens=128, temperature=0.2)
            response = await self.provider.chat(
                messages=[Message(role=Role.USER, content=prompt)],
                config=config,
            )
            import json
            text = (response.content or "").strip()
            if text.startswith("```"):
                text = text.split("\n", 1)[-1].rsplit("```", 1)[0]
            indices = json.loads(text)
            if not isinstance(indices, list):
                return self._fallback_select(task, all_rules, max_rules)

            selected = []
            for idx in indices[:max_rules]:
                if isinstance(idx, int) and 0 <= idx < len(all_rules):
                    selected.append(all_rules[idx])
            return selected

        except Exception as e:
            logger.warning("AI rule selection failed, using fallback: %s", e)
            return self._fallback_select(task, all_rules, max_rules)

    def _fallback_select(self, task: str, rules: list[Rule], max_rules: int) -> list[Rule]:
        """Fallback: regex-based rule selection."""
        context = MatchContext(task_type=task)
        matched = self._loader.matcher.get_all_relevant_rules(context)
        return matched[:max_rules]

    # ------------------------------------------------------------------
    # Git sync (central rules repo)
    # ------------------------------------------------------------------

    def _start_git_sync(self) -> None:
        """Start background thread for Git sync."""
        if not self.central_repo:
            return

        self._sync_thread = threading.Thread(
            target=self._git_sync_loop,
            daemon=True,
            name="rules-git-sync",
        )
        self._sync_thread.start()
        logger.info("Started rules Git sync thread (repo=%s)", self.central_repo)

    def _git_sync_loop(self) -> None:
        """Background loop: pull central rules repo periodically."""
        while not self._stop_sync.is_set():
            try:
                self._sync_central_repo()
            except Exception as e:
                logger.warning("Rules Git sync failed: %s", e)
            self._stop_sync.wait(_GIT_SYNC_INTERVAL)

    def _sync_central_repo(self) -> None:
        """Clone or pull the central rules repository."""
        if not self._central_dir.exists() or not (self._central_dir / ".git").exists():
            # Clone
            self._central_dir.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                ["git", "clone", "--depth=1", self.central_repo, str(self._central_dir)],
                capture_output=True, timeout=60, stdin=subprocess.DEVNULL)
            logger.info("Cloned central rules repo to %s", self._central_dir)
        else:
            # Pull
            subprocess.run(
                ["git", "-C", str(self._central_dir), "pull", "--ff-only"],
                capture_output=True, timeout=30, stdin=subprocess.DEVNULL)
            logger.info("Updated central rules repo")

        # Reload rules from central dir
        central_rules = self._load_rules_from_dir(self._central_dir, "central")
        for rule in central_rules:
            self._loader.add_rule(rule)

    # ------------------------------------------------------------------
    # Rule evolution (反思 → 规则)
    # ------------------------------------------------------------------

    async def evolve_from_reflection(
        self,
        patterns: list[str],
        pitfalls: list[str],
        knowledge: list[str],
        tags: list[str] | None = None,
    ) -> list[Rule]:
        """Convert reflection insights into rules.

        This is the "进化" mechanism — successful patterns become rules
        that guide future behavior.

        Args:
            patterns: Successful patterns to codify.
            pitfalls: Mistakes to prevent.
            knowledge: New knowledge to remember.
            tags: Tags for the new rules.

        Returns:
            List of newly created rules.
        """
        new_rules: list[Rule] = []
        tags = tags or []

        # Patterns → coding_standards rules (positive guidance)
        for pattern in patterns:
            rule = Rule(
                name=f"Learned pattern: {pattern[:50]}",
                category="learned_patterns",
                content=f"[Learned Pattern] {pattern}",
                priority=RulePriority.MEDIUM,
                scope=RuleScope.GLOBAL.value,
                auto_load=False,
                tags=["learned", "pattern"] + tags,
                metadata={"source": "reflection", "type": "pattern"},
            )
            new_rules.append(rule)

        # Pitfalls → safety rules (negative guidance, higher priority)
        for pitfall in pitfalls:
            rule = Rule(
                name=f"Avoid: {pitfall[:50]}",
                category="learned_pitfalls",
                content=f"[AVOID] {pitfall}",
                priority=RulePriority.HIGH,
                scope=RuleScope.GLOBAL.value,
                auto_load=True,
                tags=["learned", "pitfall"] + tags,
                metadata={"source": "reflection", "type": "pitfall"},
            )
            new_rules.append(rule)

        # Knowledge → general rules
        for knowledge_item in knowledge:
            rule = Rule(
                name=f"Knowledge: {knowledge_item[:50]}",
                category="learned_knowledge",
                content=f"[Knowledge] {knowledge_item}",
                priority=RulePriority.MEDIUM,
                scope=RuleScope.GLOBAL.value,
                auto_load=False,
                tags=["learned", "knowledge"] + tags,
                metadata={"source": "reflection", "type": "knowledge"},
            )
            new_rules.append(rule)

        # Register all new rules
        for rule in new_rules:
            self._loader.add_rule(rule)

        # Also persist as .md files in global rules dir
        for rule in new_rules:
            self._save_rule_as_file(rule, self._global_rules_dir)

        logger.info("Evolved %d new rules from reflection", len(new_rules))
        return new_rules

    def _save_rule_as_file(self, rule: Rule, directory: Path) -> None:
        """Save a rule as a markdown file with frontmatter."""
        # Sanitize filename
        safe_name = re.sub(r"[^\w\s-]", "", rule.name)[:60].strip()
        safe_name = re.sub(r"[\s]+", "-", safe_name).lower()
        if not safe_name:
            safe_name = f"rule-{int(time.time())}"

        fpath = directory / f"{safe_name}.md"

        # Build frontmatter
        fm = {
            "category": rule.category,
            "priority": RulePriority(rule.priority).name.lower(),
            "scope": rule.scope,
            "auto_load": rule.auto_load,
            "tags": rule.tags,
        }
        if rule.trigger_pattern:
            fm["trigger_pattern"] = rule.trigger_pattern

        content = f"---\n{yaml.dump(fm, allow_unicode=True, default_flow_style=False).strip()}\n---\n\n{rule.content}\n"

        fpath.write_text(content, encoding="utf-8")
        logger.debug("Saved rule to %s", fpath)

    # ------------------------------------------------------------------
    # Prompt integration (注入到 system prompt)
    # ------------------------------------------------------------------

    async def get_rules_prompt(self, task: str) -> str:
        """Get formatted rules for system prompt injection.

        Uses AI selection to pick the most relevant rules.

        Args:
            task: Current task description.

        Returns:
            Formatted rules text for prompt injection.
        """
        rules = await self.select_rules_for_task(task)
        if not rules:
            return ""

        lines: list[str] = ["## Active Rules\n"]
        for rule in rules:
            priority_label = RulePriority(rule.priority).name
            source = rule.metadata.get("source", "builtin")
            lines.append(f"[{priority_label}] {rule.content}")
            lines.append(f"  (source: {source}, category: {rule.category})")
            lines.append("")

        return "\n".join(lines).strip()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def add_rule_from_text(
        self,
        name: str,
        content: str,
        category: str = "general",
        priority: str = "medium",
        scope: str = "global",
        tags: list[str] | None = None,
    ) -> Rule:
        """Add a rule from plain text."""
        priority_map = {
            "low": RulePriority.LOW,
            "medium": RulePriority.MEDIUM,
            "high": RulePriority.HIGH,
            "critical": RulePriority.CRITICAL,
        }
        rule = Rule(
            name=name,
            content=content,
            category=category,
            priority=priority_map.get(priority.lower(), RulePriority.MEDIUM),
            scope=scope,
            tags=tags or [],
        )
        self._loader.add_rule(rule)
        self._save_rule_as_file(rule, self._global_rules_dir)
        return rule

    def reload(self) -> None:
        """Reload rules from all sources."""
        self.initialize()

    def stats(self) -> dict[str, Any]:
        """Get rule statistics."""
        base_stats = self._loader.stats()
        base_stats["file_rules"] = len(self._file_rules)
        base_stats["sources"] = {
            "global_dir": str(self._global_rules_dir),
            "project_dir": str(self._project_rules_dir),
            "central_dir": str(self._central_dir),
            "central_repo": self.central_repo,
        }
        return base_stats

    def stop(self) -> None:
        """Stop background sync and cleanup."""
        self._stop_sync.set()
        if self._sync_thread and self._sync_thread.is_alive():
            self._sync_thread.join(timeout=5)
        self._loader.close()
