"""Lint integration - run linters on modified files.

两个坑必须绕开：
1. subprocess 用 shell=True 时，命令不存在**不会**抛 FileNotFoundError，
   而是返回 rc=127 并在 stderr 里写 "command not found"。原实现靠 except
   FileNotFoundError 跳过，属于死代码 —— 结果所有没装的 linter 都被当成
   "lint 失败"，再生成 repair prompt 让模型去修根本不存在的问题。
2. Windows 中文环境下 linter 输出是 GBK，text=True 默认按 utf-8 解码会抛
   UnicodeDecodeError，导致 stdout 变成 None，后面切片直接 TypeError。
"""
import os
import subprocess
import time
from dataclasses import dataclass
from typing import Optional

from ._shell import decode_output as _decode, quote_path as _quote_path, tool_absent


# Default lint command templates per file extension
LINT_COMMANDS = {
    ".py": ["ruff check {file_path}", "python -m pyflakes {file_path}"],
    ".js": ["eslint {file_path}", "prettier --check {file_path}"],
    ".jsx": ["eslint {file_path}"],
    ".ts": ["eslint {file_path}", "prettier --check {file_path}"],
    ".tsx": ["eslint {file_path}"],
    ".go": ["golint {file_path}", "go vet {file_path}"],
    ".rs": ["cargo clippy -- -D warnings"],
    ".java": ["checkstyle {file_path}"],
    ".c": ["cppcheck {file_path}"],
    ".cpp": ["cppcheck {file_path}"],
    ".hpp": ["cppcheck {file_path}"],
    ".h": ["cppcheck {file_path}"],
    ".rb": ["rubocop {file_path}"],
    ".php": ["phpcs {file_path}"],
    ".sh": ["shellcheck {file_path}"],
    ".css": ["stylelint {file_path}"],
    ".html": ["htmlhint {file_path}"],
    ".json": ["jsonlint {file_path}"],
    ".yaml": ["yamllint {file_path}"],
    ".yml": ["yamllint {file_path}"],
    ".md": ["markdownlint {file_path}"],
}

# Auto-fix commands
AUTO_FIX_COMMANDS = {
    "ruff": "ruff check --fix {file_path}",
    "prettier": "prettier --write {file_path}",
    "eslint": "eslint --fix {file_path}",
    "rubocop": "rubocop -A {file_path}",
    "rustfmt": "rustfmt {file_path}",
    "gofmt": "gofmt -w {file_path}",
    "clang-format": "clang-format -i {file_path}",
    "black": "black {file_path}",
    "isort": "isort {file_path}",
}

@dataclass
class LintResult:
    file_path: str
    tool: str
    success: bool
    output: str = ""
    error: str = ""
    duration: float = 0.0
    # True 表示这个 linter 没装/不可用，本次跳过，不能算成"检查失败"
    skipped: bool = False


class LintManager:
    """Run linters on modified files with per-file command mapping."""

    def __init__(self, custom_commands: dict = None, enabled: bool = True):
        self.enabled = enabled
        self._commands = dict(LINT_COMMANDS)
        if custom_commands:
            self._commands.update(custom_commands)

    def get_lint_commands(self, file_path: str) -> list[str]:
        """Get lint commands for a file."""
        _, ext = os.path.splitext(file_path)
        basename = os.path.basename(file_path)

        # Check filename-specific rules first
        for key, cmds in self._commands.items():
            if key == basename:
                return cmds

        # Then extension
        return self._commands.get(ext, [])

    def _run_one(self, cmd: str, cwd: str, timeout: int) -> tuple[int, str, str]:
        try:
            r = subprocess.run(
                cmd, shell=True, capture_output=True, timeout=timeout, cwd=cwd, stdin=subprocess.DEVNULL)
            return r.returncode, _decode(r.stdout), _decode(r.stderr)
        except subprocess.TimeoutExpired:
            return -1, "", f"Timeout after {timeout}s"
        except Exception as e:
            return -1, "", str(e)

    @staticmethod
    def _tool_absent(rc: int, out: str, err: str) -> bool:
        return tool_absent(rc, out, err)

    def run_lint(self, file_path: str, cwd: str = ".", timeout: int = 60) -> list[LintResult]:
        """Run linters on a single file."""
        if not self.enabled:
            return []

        commands = self.get_lint_commands(file_path)
        results = []

        for cmd_template in commands:
            cmd = cmd_template.replace("{file_path}", _quote_path(file_path))
            cmd = cmd.replace("{file_name}", _quote_path(os.path.basename(file_path)))

            start = time.time()
            rc, out, err = self._run_one(cmd, cwd, timeout)
            tool = cmd.split()[0]

            if self._tool_absent(rc, out, err):
                # 工具没装：标记跳过，不污染 repair prompt
                results.append(LintResult(
                    file_path=file_path, tool=tool, success=True,
                    error="工具未安装，已跳过",
                    duration=time.time() - start, skipped=True
                ))
                continue

            results.append(LintResult(
                file_path=file_path, tool=tool,
                success=rc == 0,
                output=out[:1000],
                error=err[:1000],
                duration=time.time() - start
            ))

        return results

    def run_lint_batch(self, files: list[str], cwd: str = ".") -> list[LintResult]:
        """Run linters on multiple files."""
        all_results = []
        for f in files:
            all_results.extend(self.run_lint(f, cwd))
        return all_results

    def get_auto_fix_command(self, tool: str, file_path: str) -> Optional[str]:
        """Get auto-fix command for a linter tool."""
        for key, cmd in AUTO_FIX_COMMANDS.items():
            if key in tool.lower():
                return cmd.replace("{file_path}", _quote_path(file_path))
        return None

    @staticmethod
    def real_failures(results: list[LintResult]) -> list[LintResult]:
        """真正有问题的结果：既失败、又不是因为工具缺失跳过的。"""
        return [r for r in results if not r.success and not r.skipped]

    def format_results(self, results: list[LintResult]) -> str:
        """Format lint results for display."""
        failures = self.real_failures(results)
        if not failures:
            skipped = [r for r in results if r.skipped]
            if skipped:
                tools = sorted({r.tool for r in skipped})
                return f"未做 lint 检查：{', '.join(tools)} 未安装。"
            if not results:
                return "没有对应此文件类型的 linter。"
            return "All linters passed."

        lines = [f"Lint issues found in {len(failures)} file(s):\n"]
        for r in failures:
            lines.append(f"  {r.file_path} ({r.tool}):")
            if r.error:
                lines.append(f"    {r.error[:500]}")
            elif r.output:
                lines.append(f"    {r.output[:500]}")
            lines.append("")
        return "\n".join(lines)

    def get_repair_prompt(self, results: list[LintResult]) -> str:
        """Generate a prompt for LLM self-repair on lint failures."""
        failures = self.real_failures(results)
        if not failures:
            # 没有真失败就必须返回空，否则模型会被要求去修不存在的问题
            return ""
        return (
            f"Lint found {len(failures)} issue(s):\n"
            f"```\n{self.format_results(results)[:1500]}\n```\n"
            f"Please fix the lint issues."
        )
