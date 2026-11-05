"""Post-processing - auto-format files after edits.

和 lint_manager 同一套坑，一并修掉：
- text=True 在中文 Windows 上会抛 UnicodeDecodeError（stdout 变 None 后切片崩）
- shell=True 时工具不存在不会抛 FileNotFoundError，那个 except 是死代码；
  没装的格式化工具会被报成"格式化失败"
- shlex.quote 产出单引号，Windows cmd 不认，路径带空格时命令直接失效
"""
import os
import subprocess
import time
from dataclasses import dataclass

from ._shell import decode_output as _decode, quote_path as _quote_path, tool_absent


# Default formatter commands per extension
FORMATTER_COMMANDS = {
    ".py": ["ruff format {file_path}", "isort {file_path}"],
    ".js": ["prettier --write {file_path}"],
    ".jsx": ["prettier --write {file_path}"],
    ".ts": ["prettier --write {file_path}"],
    ".tsx": ["prettier --write {file_path}"],
    ".go": ["gofmt -w {file_path}"],
    ".rs": ["rustfmt {file_path}"],
    ".java": ["google-java-format -i {file_path}"],
    ".c": ["clang-format -i {file_path}"],
    ".cpp": ["clang-format -i {file_path}"],
    ".hpp": ["clang-format -i {file_path}"],
    ".h": ["clang-format -i {file_path}"],
    ".rb": ["rubocop -A {file_path}"],
    ".css": ["prettier --write {file_path}"],
    ".html": ["prettier --write {file_path}"],
    ".json": ["prettier --write {file_path}"],
    ".yaml": ["prettier --write {file_path}"],
    ".yml": ["prettier --write {file_path}"],
    ".md": ["prettier --write {file_path}"],
}


@dataclass
class PostProcessResult:
    file_path: str
    tool: str
    success: bool
    output: str = ""
    error: str = ""
    duration: float = 0.0
    # True 表示格式化工具没装，本次跳过
    skipped: bool = False


class PostProcessManager:
    """Auto-format files after code edits."""

    def __init__(self, custom_commands: dict = None, enabled: bool = True, auto_stage: bool = True):
        self.enabled = enabled
        self.auto_stage = auto_stage
        self._commands = dict(FORMATTER_COMMANDS)
        if custom_commands:
            self._commands.update(custom_commands)

    def get_format_commands(self, file_path: str) -> list[str]:
        """Get formatter commands for a file."""
        _, ext = os.path.splitext(file_path)
        return self._commands.get(ext, [])

    @staticmethod
    def _tool_absent(rc: int, out: str, err: str) -> bool:
        return tool_absent(rc, out, err)

    def format_file(self, file_path: str, cwd: str = ".", timeout: int = 60) -> list[PostProcessResult]:
        """Run formatters on a single file."""
        if not self.enabled:
            return []

        commands = self.get_format_commands(file_path)
        results = []

        for cmd_template in commands:
            cmd = cmd_template.replace("{file_path}", _quote_path(file_path))
            cmd = cmd.replace("{file_name}", _quote_path(os.path.basename(file_path)))
            tool = cmd.split()[0]

            start = time.time()
            try:
                r = subprocess.run(
                    cmd, shell=True, capture_output=True,
                    timeout=timeout, cwd=cwd, stdin=subprocess.DEVNULL)
                out, err = _decode(r.stdout), _decode(r.stderr)
            except subprocess.TimeoutExpired:
                results.append(PostProcessResult(
                    file_path=file_path, tool=tool, success=False,
                    error=f"Timeout after {timeout}s", duration=time.time() - start
                ))
                continue
            except Exception as e:
                results.append(PostProcessResult(
                    file_path=file_path, tool=tool, success=False,
                    error=str(e), duration=time.time() - start
                ))
                continue

            if self._tool_absent(r.returncode, out, err):
                results.append(PostProcessResult(
                    file_path=file_path, tool=tool, success=True,
                    error="工具未安装，已跳过",
                    duration=time.time() - start, skipped=True
                ))
                continue

            results.append(PostProcessResult(
                file_path=file_path, tool=tool,
                success=r.returncode == 0,
                output=out[:500],
                error=err[:500],
                duration=time.time() - start
            ))

            # 格式化成功才自动暂存
            if self.auto_stage and r.returncode == 0:
                subprocess.run(
                    f"git add {_quote_path(file_path)}",
                    shell=True, cwd=cwd, capture_output=True, stdin=subprocess.DEVNULL)

        return results

    def format_files(self, files: list[str], cwd: str = ".") -> list[PostProcessResult]:
        """Run formatters on multiple files."""
        all_results = []
        for f in files:
            all_results.extend(self.format_file(f, cwd))
        return all_results

    def format_summary(self, results: list[PostProcessResult]) -> str:
        """Format a summary of post-processing results."""
        if not results:
            return "No post-processing needed."

        success = [r for r in results if r.success and not r.skipped]
        skipped = [r for r in results if r.skipped]
        failed = [r for r in results if not r.success and not r.skipped]

        parts = [f"Post-processed {len(success)} file(s)"]
        if skipped:
            tools = sorted({r.tool for r in skipped})
            parts.append(f"  {len(skipped)} skipped（{', '.join(tools)} 未安装）")
        if failed:
            parts.append(f"  {len(failed)} failed:")
            for r in failed:
                parts.append(f"    {r.file_path} ({r.tool}): {r.error[:200]}")
        return "\n".join(parts)
