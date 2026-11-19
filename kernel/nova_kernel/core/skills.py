"""Skills system — composable instruction packs for DevAgent.

Skills are markdown-based instruction sets with YAML frontmatter metadata.
They can be loaded from:
  - Built-in skills (skills/builtin/)
  - User skills (~/.nova/skills/)
  - GitHub repositories (installed via `nova_kernel skills install <url>`)

A skill's content is injected into the system prompt when activated.

SKILL.md format:
    ---
    name: code-review
    description: Code review best practices
    version: 1.0.0
    author: nova_kernel
    tags: [code-quality, review]
    enabled: true
    ---
    # Code Review Skill
    
    When reviewing code, follow these guidelines:
    ...
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

logger = logging.getLogger(__name__)

# Directories
_BUILTIN_SKILLS_DIR = Path(__file__).resolve().parent.parent / "skills" / "builtin"
_USER_SKILLS_DIR = Path(os.path.expanduser("~/.nova/skills"))
_SKILLS_STATE_FILE = Path(os.path.expanduser("~/.nova/skills_state.json"))


@dataclass
class Skill:
    """A single skill with metadata and content."""

    name: str = ""
    description: str = ""
    version: str = "1.0.0"
    author: str = ""
    tags: list[str] = field(default_factory=list)
    enabled: bool = True
    content: str = ""  # The markdown body (after frontmatter)
    source: str = ""   # "builtin" | "user" | "github"
    path: str = ""     # Absolute path to the SKILL.md file

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "version": self.version,
            "author": self.author,
            "tags": self.tags,
            "enabled": self.enabled,
            "source": self.source,
            "path": self.path,
        }


class SkillManager:
    """Manages skill discovery, loading, installation, and activation.

    Scans directories for SKILL.md files, parses frontmatter,
    and provides skill content for system prompt injection.
    """

    def __init__(
        self,
        builtin_dir: str | Path | None = None,
        user_dir: str | Path | None = None,
    ):
        self._builtin_dir = Path(builtin_dir) if builtin_dir else _BUILTIN_SKILLS_DIR
        self._user_dir = Path(user_dir) if user_dir else _USER_SKILLS_DIR
        self._skills: dict[str, Skill] = {}
        self._state: dict[str, bool] = {}  # name -> enabled override
        self._loaded = False

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def scan(self) -> list[Skill]:
        """Scan all skill directories and return discovered skills."""
        self._skills.clear()
        self._load_state()

        # Scan built-in
        if self._builtin_dir.is_dir():
            self._scan_directory(self._builtin_dir, source="builtin")

        # Scan user
        if self._user_dir.is_dir():
            self._scan_directory(self._user_dir, source="user")

        # Apply saved enabled/disabled state overrides
        for name, enabled in self._state.items():
            if name in self._skills:
                self._skills[name].enabled = enabled

        self._loaded = True
        return list(self._skills.values())

    def list_skills(self, include_disabled: bool = True) -> list[Skill]:
        """List all known skills."""
        if not self._loaded:
            self.scan()
        skills = list(self._skills.values())
        if not include_disabled:
            skills = [s for s in skills if s.enabled]
        return skills

    def get(self, name: str) -> Skill | None:
        """Get a skill by name."""
        if not self._loaded:
            self.scan()
        return self._skills.get(name)

    def get_active_content(self) -> str:
        """Get combined content of all enabled skills for prompt injection.

        Returns:
            Combined markdown content, or empty string if no skills active.
        """
        if not self._loaded:
            self.scan()

        parts: list[str] = []
        for skill in self._skills.values():
            if skill.enabled:
                header = f"### Skill: {skill.name}"
                if skill.description:
                    header += f" — {skill.description}"
                parts.append(f"{header}\n\n{skill.content.strip()}")

        return "\n\n---\n\n".join(parts) if parts else ""

    # ------------------------------------------------------------------
    # 索引模式（按需加载）——对标 Hermes 的 skill index + Curator 生命周期
    # ------------------------------------------------------------------

    def get_index_content(self) -> str:
        """紧凑索引：每个技能只留「名字 + 一句话 + 标签」，正文按需 load。

        2026-11-18 之前注入的是全部正文（7 个技能 7653 字符，占系统提示 37%）。
        实测：7 个技能里单次任务平均只用到 1 个，其余是纯开销。
        索引约 600 字符，正文由 load_skill 工具按需拉进对话。
        """
        if not self._loaded:
            self.scan()

        lines: list[str] = [
            "以下技能按需加载：只用索引，正文在真正需要时调用 `load_skill(name)`。",
            "",
        ]
        for skill in sorted(self._skills.values(), key=lambda s: s.name):
            if not skill.enabled:
                continue
            desc = (skill.description or "").strip().replace("\n", " ")
            if len(desc) > 60:
                desc = desc[:60].rstrip() + "…"
            tags = f" [{', '.join(skill.tags)}]" if skill.tags else ""
            lines.append(f"- `{skill.name}` — {desc}{tags}")
        if len(lines) == 2:
            return ""
        return "\n".join(lines)

    def get_skill_content(self, name: str) -> str | None:
        """返回单个技能的完整正文（标题 + markdown 体），找不到返回 None。"""
        if not self._loaded:
            self.scan()
        skill = self._skills.get(name)
        if skill is None:
            # 容错：大小写、空格差异
            norm = name.strip().lower()
            for k, v in self._skills.items():
                if k.lower() == norm:
                    skill = v
                    break
        if skill is None or not skill.enabled:
            return None
        header = f"### Skill: {skill.name}"
        if skill.description:
            header += f" — {skill.description}"
        return f"{header}\n\n{skill.content.strip()}"

    # ------------------------------------------------------------------
    # 使用遥测（谁被真正 load 过）
    # ------------------------------------------------------------------

    def _usage_path(self) -> Path:
        return Path(os.path.expanduser("~/.nova/skill_usage.json"))

    def get_usage(self) -> dict[str, dict[str, Any]]:
        try:
            with open(self._usage_path(), encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def record_usage(self, name: str) -> None:
        """记一次 load。best-effort：失败只记日志，绝不影响工具调用。"""
        try:
            path = self._usage_path()
            path.parent.mkdir(parents=True, exist_ok=True)
            data = self.get_usage()
            entry = data.get(name) or {}
            entry["loads"] = int(entry.get("loads", 0)) + 1
            entry["lastAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
            data[name] = entry
            tmp = path.with_suffix(".tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
            os.replace(tmp, path)
        except Exception as e:  # pragma: no cover - 遥测不影响主流程
            logger.debug("记录技能使用失败：%s", e)

    def enable(self, name: str) -> bool:
        """Enable a skill by name."""
        if not self._loaded:
            self.scan()
        skill = self._skills.get(name)
        if not skill:
            return False
        skill.enabled = True
        self._state[name] = True
        self._save_state()
        return True

    def disable(self, name: str) -> bool:
        """Disable a skill by name."""
        if not self._loaded:
            self.scan()
        skill = self._skills.get(name)
        if not skill:
            return False
        skill.enabled = False
        self._state[name] = False
        self._save_state()
        return True

    def install_from_github(self, url: str, name: str | None = None) -> Skill | None:
        """Install a skill from a GitHub repository.

        Args:
            url: GitHub repository URL (https://github.com/user/repo).
                 Optionally append #skill-name for multi-skill repos.
            name: Override skill directory name (optional).

        Returns:
            Installed Skill object, or None on failure.

        Raises:
            RuntimeError: If git clone fails.
        """
        self._user_dir.mkdir(parents=True, exist_ok=True)

        # Parse URL for fragment (subdirectory)
        skill_subdir = None
        if "#" in url:
            url, fragment = url.rsplit("#", 1)
            skill_subdir = fragment

        # Determine directory name from URL
        repo_name = url.rstrip("/").split("/")[-1]
        if repo_name.endswith(".git"):
            repo_name = repo_name[:-4]
        dest_name = name or repo_name
        dest = self._user_dir / dest_name

        if dest.exists():
            logger.info("Skill directory already exists, updating: %s", dest)
            try:
                subprocess.run(
                    ["git", "-C", str(dest), "pull", "--ff-only"],
                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
                    check=True, stdin=subprocess.DEVNULL)
            except subprocess.CalledProcessError as e:
                raise RuntimeError(f"Failed to update skill: {e.stderr}") from e
        else:
            try:
                result = subprocess.run(
                    ["git", "clone", "--depth=1", url, str(dest)],
                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, stdin=subprocess.DEVNULL)
                if result.returncode != 0:
                    raise RuntimeError(f"git clone failed: {result.stderr}")
            except FileNotFoundError:
                raise RuntimeError("git is not installed or not in PATH")

        # Look for SKILL.md
        skill_dir = dest / skill_subdir if skill_subdir else dest
        skill_md = skill_dir / "SKILL.md"
        if not skill_md.exists():
            # Search recursively
            candidates = list(dest.rglob("SKILL.md"))
            if candidates:
                skill_md = candidates[0]
            else:
                # Clean up on failure
                shutil.rmtree(dest, ignore_errors=True)
                raise RuntimeError(f"No SKILL.md found in {url}")

        # Parse and register
        skill = self._parse_skill_file(skill_md, source="github")
        if skill:
            self._skills[skill.name] = skill
            self._state[skill.name] = True
            self._save_state()

        return skill

    def remove(self, name: str) -> bool:
        """Remove an installed (user/github) skill.

        Built-in skills cannot be removed, only disabled.
        """
        if not self._loaded:
            self.scan()
        skill = self._skills.get(name)
        if not skill:
            return False
        if skill.source == "builtin":
            # Can't remove built-in, only disable
            return self.disable(name)

        # Remove the directory
        skill_path = Path(skill.path).parent
        if skill_path.is_dir():
            shutil.rmtree(skill_path, ignore_errors=True)

        # Also remove parent if it was our install dir
        parent = skill_path.parent
        if parent != self._user_dir and parent.is_dir():
            # Check if this was a cloned repo
            git_dir = parent / ".git"
            if git_dir.is_dir():
                shutil.rmtree(parent, ignore_errors=True)

        del self._skills[name]
        self._state.pop(name, None)
        self._save_state()
        return True

    def reload(self) -> list[Skill]:
        """Force re-scan all skill directories."""
        self._loaded = False
        return self.scan()

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _scan_directory(self, directory: Path, source: str) -> None:
        """Scan a directory tree for SKILL.md files.

        用 os.walk(followlinks=True) 而不是 Path.rglob：
        rglob 不跟符号链接，把技能目录从别处 ln 过来就永远扫不到（2026-11-19 踩过）。
        """
        for root, _dirs, files in os.walk(directory, followlinks=True):
            if "SKILL.md" not in files:
                continue
            skill_md = Path(root) / "SKILL.md"
            skill = self._parse_skill_file(skill_md, source=source)
            if skill:
                # Don't overwrite existing (user overrides built-in)
                if skill.name not in self._skills:
                    self._skills[skill.name] = skill

    @staticmethod
    def _parse_skill_file(path: Path, source: str) -> Skill | None:
        """Parse a SKILL.md file with YAML frontmatter.

        Args:
            path: Path to the SKILL.md file.
            source: Source type ("builtin", "user", "github").

        Returns:
            Parsed Skill, or None if parsing fails.
        """
        try:
            text = path.read_text(encoding="utf-8")
        except Exception as e:
            logger.error("Failed to read skill file %s: %s", path, e)
            return None

        # Parse frontmatter (between --- delimiters)
        metadata: dict[str, Any] = {}
        content = text

        frontmatter_match = re.match(r"^---\s*\n(.*?)\n---\s*\n?(.*)", text, re.DOTALL)
        if frontmatter_match:
            yaml_block = frontmatter_match.group(1)
            content = frontmatter_match.group(2)
            try:
                metadata = yaml.safe_load(yaml_block) or {}
            except yaml.YAMLError as e:
                logger.warning("Invalid YAML frontmatter in %s: %s", path, e)

        name = metadata.get("name", path.parent.name)
        if not name:
            name = path.stem.lower()

        return Skill(
            name=name,
            description=metadata.get("description", ""),
            version=metadata.get("version", "1.0.0"),
            author=metadata.get("author", ""),
            tags=metadata.get("tags", []),
            enabled=metadata.get("enabled", True),
            content=content.strip(),
            source=source,
            path=str(path.resolve()),
        )

    def _load_state(self) -> None:
        """Load enabled/disabled state from disk."""
        if _SKILLS_STATE_FILE.exists():
            try:
                with open(_SKILLS_STATE_FILE) as f:
                    self._state = json.load(f)
            except Exception as e:
                logger.warning("Failed to load skills state: %s", e)
                self._state = {}

    def _save_state(self) -> None:
        """Save enabled/disabled state to disk."""
        _SKILLS_STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
        try:
            with open(_SKILLS_STATE_FILE, "w") as f:
                json.dump(self._state, f, indent=2)
        except Exception as e:
            logger.error("Failed to save skills state: %s", e)
