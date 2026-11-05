"""Diff manager - collect and visualize code changes."""
import os
import subprocess
from dataclasses import dataclass


@dataclass
class FileDiff:
    file_path: str
    status: str  # A/M/D/R/C
    additions: int = 0
    deletions: int = 0
    diff_text: str = ""


class DiffManager:
    """Collect and format code diffs."""

    def __init__(self, repo_path: str = "."):
        self.repo_path = repo_path

    def _run(self, cmd: str, timeout: int = 30) -> tuple[int, str, str]:
        try:
            result = subprocess.run(
                cmd, shell=True, capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=timeout, cwd=self.repo_path, stdin=subprocess.DEVNULL)
            return result.returncode, result.stdout, result.stderr
        except Exception as e:
            return -1, "", str(e)

    def get_changed_files(self) -> list[FileDiff]:
        """Get list of changed files with status."""
        # Stage untracked files temporarily
        self._run("git add -N .")
        rc, out, _ = self._run("git diff --name-status HEAD")
        self._run("git reset")

        files = []
        for line in out.strip().split("\n"):
            if not line.strip():
                continue
            parts = line.split("\t")
            if len(parts) >= 2:
                status = parts[0][0]
                fpath = parts[-1]
                files.append(FileDiff(file_path=fpath, status=status))
        return files

    def get_file_diff(self, file_path: str, context_lines: int = 3) -> FileDiff:
        """Get diff for a specific file."""
        # Handle untracked files
        self._run(f"git add -N {file_path}")
        rc, out, _ = self._run(f"git diff HEAD -- {file_path}")
        self._run(f"git reset -- {file_path}")

        # Get stats
        rc2, stat_out, _ = self._run(f"git diff --numstat HEAD -- {file_path}")
        additions, deletions = 0, 0
        if stat_out.strip():
            parts = stat_out.strip().split()
            if len(parts) >= 2:
                additions = int(parts[0]) if parts[0] != "-" else 0
                deletions = int(parts[1]) if parts[1] != "-" else 0

        return FileDiff(
            file_path=file_path,
            status="M",
            additions=additions,
            deletions=deletions,
            diff_text=out[:5000]
        )

    def get_all_diffs(self, max_file_size: int = 10000) -> list[FileDiff]:
        """Get diffs for all changed files."""
        changed = self.get_changed_files()
        diffs = []
        for f in changed:
            if f.status == "D":
                diffs.append(FileDiff(
                    file_path=f.file_path, status="D",
                    deletions=1, diff_text=f"(deleted)"
                ))
            else:
                diff = self.get_file_diff(f.file_path)
                # Skip huge diffs
                if len(diff.diff_text) > max_file_size:
                    diff.diff_text = diff.diff_text[:max_file_size] + f"\n... (truncated, {len(diff.diff_text)} chars total)"
                diffs.append(diff)
        return diffs

    def format_summary(self, diffs: list[FileDiff]) -> str:
        """Format a summary of all diffs."""
        if not diffs:
            return "No changes."

        lines = [f"Changed {len(diffs)} file(s):\n"]
        total_add = sum(d.additions for d in diffs)
        total_del = sum(d.deletions for d in diffs)
        lines.append(f"Total: +{total_add}/-{total_del}\n")

        for d in diffs:
            icon = {"A": "🆕", "M": "✏️", "D": "🗑️", "R": "📝", "C": "📋"}.get(d.status, "📄")
            lines.append(f"  {icon} {d.file_path}  (+{d.additions}/-{d.deletions})")
        return "\n".join(lines)

    def format_diff_text(self, diffs: list[FileDiff], max_lines: int = 100) -> str:
        """Format diff text for display."""
        lines = []
        for d in diffs:
            if not d.diff_text:
                continue
            lines.append(f"\n--- {d.file_path} ---")
            diff_lines = d.diff_text.split("\n")
            if len(diff_lines) > max_lines:
                lines.extend(diff_lines[:max_lines])
                lines.append(f"... ({len(diff_lines) - max_lines} more lines)")
            else:
                lines.extend(diff_lines)
        return "\n".join(lines)
