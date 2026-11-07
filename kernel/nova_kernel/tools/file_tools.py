"""File operation tools for DevAgent.

Provides:
  - ReadFileTool: Read files with offset/limit pagination, line numbers, binary detection
  - WriteFileTool: Write files with auto mkdir, diff preview
  - PatchFileTool: Find-and-replace with fuzzy matching (9 strategies)
  - SearchFileTool: Ripgrep-style content search with regex + glob filtering
  - ListDirectoryTool: Directory listing with sorting and filtering
"""

from __future__ import annotations

import difflib
import fnmatch
import logging
import os
import re
import stat
import subprocess
import time
from pathlib import Path
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

MAX_READ_CHARS = 100_000
BINARY_CHECK_BYTES = 8192
_BLOCKED_DEVICE_PATHS = frozenset({
    "/dev/zero", "/dev/random", "/dev/urandom", "/dev/full",
    "/dev/stdin", "/dev/tty", "/dev/console",
    "/dev/stdout", "/dev/stderr",
})


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _is_binary(filepath: str) -> bool:
    """Detect if a file is binary by reading the first chunk.

    注意：不能直接数"非 ASCII 字节"比例。UTF-8 的中文一个字符占 3 个字节，
    全是 >= 0x80 的字节，按老写法只要文件里中文注释超过三成就会被判成二进制，
    read_file 直接拒绝读 —— 中文项目里等于废掉整个读文件能力（实测踩过）。
    正确做法是先按 UTF-8 解码，解得开且没有控制字符就是文本。
    """
    try:
        with open(filepath, "rb") as f:
            chunk = f.read(BINARY_CHECK_BYTES)
        if not chunk:
            return False
        # Null bytes indicate binary
        if b"\x00" in chunk:
            return True
        # 能按 UTF-8 解开就是文本（截断的多字节序列用 ignore 容错）
        try:
            chunk.decode("utf-8")
            return False
        except UnicodeDecodeError:
            pass
        # 解不开就看控制字符占比，只数真正的控制字符，不碰高位字节
        ctrl = sum(1 for b in chunk if b < 32 and b not in (9, 10, 13, 12, 8))
        return ctrl / max(len(chunk), 1) > 0.30
    except Exception:
        return False


def _is_blocked_device(filepath: str) -> bool:
    """Return True if the path would hang the process."""
    normalized = os.path.expanduser(filepath)
    return normalized in _BLOCKED_DEVICE_PATHS


def _safe_resolve_path(path: str) -> str:
    """Resolve a path and confine it to the agent workspace.

    The old implementation only did abspath/expanduser, despite the name:
    a model-supplied absolute path or symlink could reach anywhere on the host
    (credentials, ssh keys, system files). All file tools funnel through here;
    ValueError is caught by tool_registry and returned as a tool error.
    """
    from nova_kernel.tools.path_guard import resolve_within_workspace
    return resolve_within_workspace(path)


def _format_size(size_bytes: int) -> str:
    """Format file size in human-readable form."""
    for unit in ('B', 'KB', 'MB', 'GB'):
        if size_bytes < 1024:
            return f"{size_bytes:.1f}{unit}" if unit != 'B' else f"{size_bytes}{unit}"
        size_bytes /= 1024
    return f"{size_bytes:.1f}TB"


# =========================================================================
# Fuzzy Match Engine (inspired by Hermes patch tool)
# =========================================================================

class FuzzyMatcher:
    """Multi-strategy fuzzy matching for find-and-replace.

    Strategies (in order of preference):
    1. Exact match
    2. Normalized whitespace (tabs↔spaces, trailing whitespace)
    3. Strip leading/trailing blank lines
    4. Case-insensitive match
    5. Indentation-agnostic match (strip all leading whitespace)
    6. Comment-aware match (strip comment prefixes)
    7. Single-line trimmed match (each line stripped)
    8. Compressed whitespace (all whitespace → single space)
    9. Substring proximity (find closest substring)
    """

    @staticmethod
    def find(content: str, search: str) -> tuple[int, int] | None:
        """Find search text in content using fuzzy strategies.

        Returns (start, end) character indices or None.
        """
        if not search:
            return None

        strategies = [
            FuzzyMatcher._exact,
            FuzzyMatcher._normalized_whitespace,
            FuzzyMatcher._stripped_blank_lines,
            FuzzyMatcher._case_insensitive,
            FuzzyMatcher._indentation_agnostic,
            FuzzyMatcher._line_trimmed,
            FuzzyMatcher._compressed_whitespace,
            FuzzyMatcher._substring_proximity,
        ]

        for strategy in strategies:
            result = strategy(content, search)
            if result is not None:
                return result
        return None

    @staticmethod
    def _exact(content: str, search: str) -> tuple[int, int] | None:
        idx = content.find(search)
        if idx >= 0:
            return (idx, idx + len(search))
        return None

    @staticmethod
    def _normalized_whitespace(content: str, search: str) -> tuple[int, int] | None:
        def norm(s: str) -> str:
            # Replace tabs with spaces, collapse trailing whitespace on each line
            lines = s.split('\n')
            return '\n'.join(l.rstrip().replace('\t', '    ') for l in lines)

        nc = norm(content)
        ns = norm(search)
        idx = nc.find(ns)
        if idx < 0:
            return None

        # Map back to original positions
        # Find the line range in original content
        lines_before = nc[:idx].count('\n')
        search_lines = ns.count('\n')
        lines_after = lines_before + search_lines

        orig_lines = content.split('\n')
        start = sum(len(l) + 1 for l in orig_lines[:lines_before])
        end = sum(len(l) + 1 for l in orig_lines[:lines_after + 1])
        return (start, min(end, len(content)))

    @staticmethod
    def _stripped_blank_lines(content: str, search: str) -> tuple[int, int] | None:
        """Match after stripping leading/trailing blank lines from search."""
        stripped = search.strip('\n\r')
        if stripped == search:
            return None
        result = FuzzyMatcher._exact(content, stripped)
        if result:
            return result
        # Try normalized whitespace on stripped version
        return FuzzyMatcher._normalized_whitespace(content, stripped)

    @staticmethod
    def _case_insensitive(content: str, search: str) -> tuple[int, int] | None:
        idx = content.lower().find(search.lower())
        if idx >= 0:
            return (idx, idx + len(search))
        return None

    @staticmethod
    def _indentation_agnostic(content: str, search: str) -> tuple[int, int] | None:
        """Strip all leading whitespace from each line."""
        def strip_indent(s: str) -> str:
            return '\n'.join(l.lstrip() for l in s.split('\n'))

        sc = strip_indent(content)
        ss = strip_indent(search)
        idx = sc.find(ss)
        if idx < 0:
            return None

        # Map back: find the line in original
        line_num = sc[:idx].count('\n')
        search_line_count = ss.count('\n')
        orig_lines = content.split('\n')
        start = sum(len(l) + 1 for l in orig_lines[:line_num])
        end = sum(len(l) + 1 for l in orig_lines[:line_num + search_line_count + 1])
        return (start, min(end, len(content)))

    @staticmethod
    def _line_trimmed(content: str, search: str) -> tuple[int, int] | None:
        """Match where each line has been stripped."""
        def trim_lines(s: str) -> str:
            return '\n'.join(l.strip() for l in s.split('\n'))

        tc = trim_lines(content)
        ts = trim_lines(search)
        idx = tc.find(ts)
        if idx < 0:
            return None

        line_num = tc[:idx].count('\n')
        search_lines = ts.count('\n')
        orig_lines = content.split('\n')
        start = sum(len(l) + 1 for l in orig_lines[:line_num])
        end = sum(len(l) + 1 for l in orig_lines[:line_num + search_lines + 1])
        return (start, min(end, len(content)))

    @staticmethod
    def _compressed_whitespace(content: str, search: str) -> tuple[int, int] | None:
        """Compress all whitespace to single spaces."""
        def compress(s: str) -> str:
            return re.sub(r'\s+', ' ', s).strip()

        cc = compress(content)
        cs = compress(search)
        idx = cc.find(cs)
        if idx < 0:
            return None

        # Approximate mapping — find closest line boundary
        words_before = cc[:idx].split()
        orig_words = content.split()
        if not words_before:
            start = 0
        else:
            # Find position in original
            search_in_orig = ' '.join(words_before[-min(3, len(words_before)):])
            pos = content.find(search_in_orig)
            start = pos + len(search_in_orig) if pos >= 0 else 0

        search_word_count = len(cs.split())
        # Find end position
        end_search = ' '.join(cs.split()[-min(3, len(cs.split())):])
        end_pos = content.find(end_search, start)
        end = end_pos + len(end_search) if end_pos >= 0 else start + len(search)

        return (max(0, start), min(end, len(content)))

    @staticmethod
    def _substring_proximity(content: str, search: str) -> tuple[int, int] | None:
        """Find the best fuzzy substring match using difflib."""
        if len(search) < 10:
            return None

        # Use SequenceMatcher to find the best match region
        sm = difflib.SequenceMatcher(None, search, content, autojunk=False)
        blocks = sm.get_matching_blocks()
        if not blocks:
            return None

        # Find the largest contiguous match
        best = max(blocks, key=lambda b: b.size)
        if best.size < len(search) * 0.5:
            return None

        # Expand the match to cover the full search length
        content_start = best.b
        content_end = best.b + best.size

        # Try to expand to cover the full search string length
        desired_len = len(search)
        current_len = content_end - content_start
        expand = (desired_len - current_len) // 2
        content_start = max(0, content_start - expand)
        content_end = min(len(content), content_end + expand)

        return (content_start, content_end)


# =========================================================================
# 1. ReadFileTool
# =========================================================================

class ReadFileTool(Tool):
    """Read a text file with offset/limit pagination, line numbers, and binary detection."""

    def name(self) -> str:
        return "read_file"

    def description(self) -> str:
        return (
            "Read a text file with line numbers. Supports offset/limit for large files. "
            "Output format: 'LINE_NUM|CONTENT'. Binary files are detected and rejected. "
            "Use offset and limit to read specific sections of large files."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Path to the file to read (absolute, relative, or ~/path)",
                },
                "offset": {
                    "type": "integer",
                    "description": "Line number to start reading from (1-indexed, default: 1)",
                    "minimum": 1,
                    "default": 1,
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum number of lines to read (default: 500, max: 2000)",
                    "minimum": 1,
                    "maximum": 2000,
                    "default": 500,
                },
            },
            "required": ["path"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        path = _safe_resolve_path(args["path"])
        offset = args.get("offset", 1)
        limit = args.get("limit", 500)

        # Guard: blocked devices
        if _is_blocked_device(path):
            return ToolResult(
                content=f"Refused: {path} is a device file that would block or produce infinite output.",
                is_error=True,
            )

        # Guard: file exists
        if not os.path.exists(path):
            # Suggest similar filenames
            parent = os.path.dirname(path)
            basename = os.path.basename(path)
            suggestions = []
            if os.path.isdir(parent):
                candidates = os.listdir(parent)
                matches = difflib.get_close_matches(basename, candidates, n=3, cutoff=0.5)
                suggestions = [os.path.join(parent, m) for m in matches]
            hint = ""
            if suggestions:
                hint = f"\nDid you mean: {', '.join(suggestions)}?"
            return ToolResult(content=f"File not found: {path}{hint}", is_error=True, metadata={"no_retry": True})

        if os.path.isdir(path):
            return ToolResult(
                content=f"{path} is a directory, not a file. Use list_directory instead.",
                is_error=True,
                metadata={"no_retry": True},
            )

        # Guard: binary file
        if _is_binary(path):
            return ToolResult(
                content=f"Binary file detected: {path} (cannot read as text)",
                is_error=True,
                metadata={"no_retry": True},
            )

        try:
            with open(path, "r", errors="replace") as f:
                lines = f.readlines()
        except PermissionError:
            return ToolResult(content=f"Permission denied: {path}", is_error=True, metadata={"no_retry": True})
        except Exception as e:
            return ToolResult(content=f"Error reading {path}: {e}", is_error=True)

        total_lines = len(lines)
        start = max(0, offset - 1)  # Convert to 0-indexed
        end = min(total_lines, start + limit)
        selected = lines[start:end]

        if not selected:
            return ToolResult(
                content=f"File has {total_lines} lines. Requested range [{offset}:{offset + limit}] is empty.",
                is_error=True,
            )

        # Build output with line numbers
        numbered = [f"{i + start + 1}|{l.rstrip()}" for i, l in enumerate(selected)]
        output = "\n".join(numbered)

        # Truncate if too many chars
        truncated = ""
        if len(output) > MAX_READ_CHARS:
            output = output[:MAX_READ_CHARS]
            truncated = f"\n... (output truncated at {MAX_READ_CHARS} chars)"

        # File info header
        file_size = os.path.getsize(path)
        header = f"[{path}] ({total_lines} lines, {_format_size(file_size)})"

        # Hint for large files
        hint = ""
        if total_lines > limit and end < total_lines:
            hint = f"\n... showing lines {start + 1}-{end} of {total_lines}. Use offset={end + 1} for more."

        return ToolResult(content=f"{header}\n{output}{truncated}{hint}")


# =========================================================================
# 2. WriteFileTool
# =========================================================================

class WriteFileTool(Tool):
    """Write content to a file with auto directory creation and diff preview."""

    def name(self) -> str:
        return "write_file"

    def description(self) -> str:
        return (
            "Write content to a file, completely replacing existing content. "
            "Creates parent directories automatically. Shows a diff preview when overwriting. "
            "OVERWRITES the entire file — use patch_file for targeted edits."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Path to the file to write (will be created if doesn't exist)",
                },
                "content": {
                    "type": "string",
                    "description": "Complete content to write to the file",
                },
            },
            "required": ["path", "content"],
        }

    def needs_approval(self) -> bool:
        return True

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        path = _safe_resolve_path(args["path"])
        content = args["content"]

        # Read existing content for diff
        old_content = None
        if os.path.exists(path):
            try:
                with open(path, "r", errors="replace") as f:
                    old_content = f.read()
            except Exception:
                old_content = None

        # Create parent directories
        parent = os.path.dirname(path)
        if parent:
            try:
                os.makedirs(parent, exist_ok=True)
            except OSError as e:
                return ToolResult(content=f"Cannot create directory {parent}: {e}", is_error=True)

        # Write file
        try:
            with open(path, "w") as f:
                f.write(content)
        except PermissionError:
            return ToolResult(content=f"Permission denied: {path}", is_error=True)
        except Exception as e:
            return ToolResult(content=f"Error writing {path}: {e}", is_error=True)

        # Build result
        lines_written = content.count('\n') + 1
        bytes_written = len(content.encode('utf-8'))
        result_parts = [f"Written {bytes_written} bytes ({lines_written} lines) to {path}"]

        # Generate diff preview if overwriting
        if old_content is not None and old_content != content:
            diff = difflib.unified_diff(
                old_content.splitlines(keepends=True),
                content.splitlines(keepends=True),
                fromfile=f"a/{os.path.basename(path)}",
                tofile=f"b/{os.path.basename(path)}",
                n=3,
            )
            diff_str = ''.join(diff)
            if diff_str:
                # Truncate long diffs
                if len(diff_str) > 3000:
                    diff_str = diff_str[:3000] + "\n... (diff truncated)"
                result_parts.append(f"\nDiff preview:\n{diff_str}")

        return ToolResult(content='\n'.join(result_parts))


# =========================================================================
# 3. PatchFileTool
# =========================================================================

class PatchFileTool(Tool):
    """Find and replace text in a file with multi-strategy fuzzy matching."""

    def name(self) -> str:
        return "patch_file"

    def description(self) -> str:
        return (
            "Find and replace text in a file. Uses fuzzy matching with 8 strategies "
            "so minor whitespace/indentation differences won't break the replacement. "
            "Returns a unified diff of the change. Use this instead of write_file for "
            "targeted edits to preserve the rest of the file."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "File path to edit",
                },
                "old_text": {
                    "type": "string",
                    "description": "Text to find in the file. Should be unique unless replace_all=true. "
                                   "Include enough surrounding context to ensure uniqueness.",
                },
                "new_text": {
                    "type": "string",
                    "description": "Replacement text. Can be empty string to delete the matched text.",
                },
                "replace_all": {
                    "type": "boolean",
                    "description": "Replace all occurrences instead of requiring a unique match (default: false)",
                    "default": False,
                },
            },
            "required": ["path", "old_text", "new_text"],
        }

    def needs_approval(self) -> bool:
        return True

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        path = _safe_resolve_path(args["path"])
        old_text = args["old_text"]
        new_text = args["new_text"]
        replace_all = args.get("replace_all", False)

        if not os.path.exists(path):
            return ToolResult(content=f"File not found: {path}", is_error=True, metadata={"no_retry": True})

        if os.path.isdir(path):
            return ToolResult(content=f"{path} is a directory", is_error=True, metadata={"no_retry": True})

        # Guard: binary
        if _is_binary(path):
            return ToolResult(content=f"Binary file detected: {path}", is_error=True, metadata={"no_retry": True})

        try:
            with open(path, "r", errors="replace") as f:
                content = f.read()
        except Exception as e:
            return ToolResult(content=f"Error reading {path}: {e}", is_error=True)

        # Try exact match first
        count = content.count(old_text) if old_text in content else 0

        if count > 0:
            # Exact match found
            if not replace_all and count > 1:
                return ToolResult(
                    content=f"Found {count} occurrences of old_text in {path}. "
                            f"Set replace_all=true to replace all, or provide more context for a unique match.",
                    is_error=True,
                )
            if replace_all:
                new_content = content.replace(old_text, new_text)
            else:
                new_content = content.replace(old_text, new_text, 1)
        else:
            # Try fuzzy matching
            match_range = FuzzyMatcher.find(content, old_text)
            if match_range is None:
                return ToolResult(
                    content=f"Text not found in {path} (tried exact + 8 fuzzy strategies).",
                    is_error=True,
                )
            start, end = match_range
            new_content = content[:start] + new_text + content[end:]

        # Write back
        try:
            with open(path, "w") as f:
                f.write(new_content)
        except Exception as e:
            return ToolResult(content=f"Error writing {path}: {e}", is_error=True)

        # Generate diff
        diff = difflib.unified_diff(
            content.splitlines(keepends=True),
            new_content.splitlines(keepends=True),
            fromfile=f"a/{os.path.basename(path)}",
            tofile=f"b/{os.path.basename(path)}",
            n=3,
        )
        diff_str = ''.join(diff)
        if len(diff_str) > 3000:
            diff_str = diff_str[:3000] + "\n... (diff truncated)"

        method = "exact" if count > 0 else "fuzzy"
        return ToolResult(content=f"Patched {path} ({method} match)\n{diff_str}")


# =========================================================================
# 4. SearchFileTool
# =========================================================================

class SearchFileTool(Tool):
    """Ripgrep-style file content search with regex and glob filtering."""

    def name(self) -> str:
        return "search_files"

    def description(self) -> str:
        return (
            "Search file contents or find files by name. Ripgrep-backed, faster than shell equivalents. "
            "Content search (target='content'): Regex search inside files. "
            "File search (target='files'): Find files by glob pattern. "
            "Supports output modes: content, files_only, count."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "pattern": {
                    "type": "string",
                    "description": "Regex pattern for content search, or glob pattern for file search",
                },
                "target": {
                    "type": "string",
                    "enum": ["content", "files"],
                    "description": "'content' searches inside file contents, 'files' finds files by name",
                    "default": "content",
                },
                "path": {
                    "type": "string",
                    "description": "Directory or file to search in (default: current directory)",
                    "default": ".",
                },
                "file_glob": {
                    "type": "string",
                    "description": "Filter files by pattern (e.g. '*.py' to only search Python files)",
                },
                "output_mode": {
                    "type": "string",
                    "enum": ["content", "files_only", "count"],
                    "description": "Output format: 'content' with line numbers, 'files_only', or 'count'",
                    "default": "content",
                },
                "context": {
                    "type": "integer",
                    "description": "Number of context lines before and after each match",
                    "default": 0,
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum number of results to return",
                    "default": 50,
                },
                "offset": {
                    "type": "integer",
                    "description": "Skip first N results for pagination",
                    "default": 0,
                },
            },
            "required": ["pattern"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        pattern = args["pattern"]
        target = args.get("target", "content")
        search_path = args.get("path", ".")
        file_glob = args.get("file_glob")
        output_mode = args.get("output_mode", "content")
        ctx_lines = args.get("context", 0)
        limit = args.get("limit", 50)
        offset = args.get("offset", 0)

        search_path = _safe_resolve_path(search_path)

        if target == "files":
            return await self._search_files(pattern, search_path, file_glob, limit, offset)
        else:
            return await self._search_content(
                pattern, search_path, file_glob, output_mode, ctx_lines, limit, offset
            )

    async def _search_files(
        self, glob_pattern: str, search_path: str, file_glob: str | None,
        limit: int, offset: int
    ) -> ToolResult:
        """Find files by glob pattern."""
        if not os.path.exists(search_path):
            return ToolResult(content=f"Path not found: {search_path}", is_error=True)

        matches = []
        try:
            for root, dirs, files in os.walk(search_path):
                # Skip hidden directories
                dirs[:] = [d for d in dirs if not d.startswith('.')]
                for fname in files:
                    full_path = os.path.join(root, fname)
                    rel_path = os.path.relpath(full_path, search_path)
                    if fnmatch.fnmatch(fname, glob_pattern) or fnmatch.fnmatch(rel_path, glob_pattern):
                        if file_glob and not fnmatch.fnmatch(fname, file_glob):
                            continue
                        mtime = os.path.getmtime(full_path)
                        matches.append((mtime, rel_path))
        except PermissionError as e:
            return ToolResult(content=f"Permission denied: {e}", is_error=True)

        # Sort by modification time (newest first)
        matches.sort(key=lambda x: x[0], reverse=True)
        total = len(matches)
        page = matches[offset:offset + limit]

        if not page:
            return ToolResult(content=f"No files matching '{glob_pattern}' found in {search_path}")

        lines = []
        for mtime, path in page:
            ts = time.strftime("%Y-%m-%d %H:%M", time.localtime(mtime))
            lines.append(f"  {ts}  {path}")

        header = f"Found {total} files matching '{glob_pattern}'"
        if total > limit:
            header += f" (showing {offset + 1}-{offset + len(page)})"
        return ToolResult(content=f"{header}\n" + "\n".join(lines))

    async def _search_content(
        self, pattern: str, search_path: str, file_glob: str | None,
        output_mode: str, ctx_lines: int, limit: int, offset: int
    ) -> ToolResult:
        """Search file contents using regex."""
        if not os.path.exists(search_path):
            return ToolResult(content=f"Path not found: {search_path}", is_error=True)

        # Try ripgrep first (much faster)
        try:
            return await self._ripgrep_search(
                pattern, search_path, file_glob, output_mode, ctx_lines, limit, offset
            )
        except FileNotFoundError:
            pass  # rg not installed, fall through to Python search

        # Fallback: Python regex search
        return await self._python_search(
            pattern, search_path, file_glob, output_mode, ctx_lines, limit, offset
        )

    async def _ripgrep_search(
        self, pattern: str, search_path: str, file_glob: str | None,
        output_mode: str, ctx_lines: int, limit: int, offset: int
    ) -> ToolResult:
        """Use ripgrep for fast searching."""
        import asyncio
        cmd = ["rg", "--no-heading", "--line-number", "--color=never"]

        if output_mode == "files_only":
            cmd.append("--files-with-matches")
        elif output_mode == "count":
            cmd.append("--count")

        if ctx_lines > 0:
            cmd.extend(["--context", str(ctx_lines)])

        if file_glob:
            cmd.extend(["--glob", file_glob])

        # Add offset/limit via head
        cmd.extend(["--max-count", str(limit * 2)])  # Get more to account for context lines

        cmd.extend(["-e", pattern, search_path])

        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=30)

        if proc.returncode not in (0, 1):  # 1 = no matches
            raise FileNotFoundError("ripgrep failed")

        output = stdout.decode(errors="replace").strip()
        if not output:
            return ToolResult(content=f"No matches for '{pattern}' in {search_path}")

        # Apply offset (line-based)
        lines = output.split('\n')
        if offset > 0:
            lines = lines[offset:]
        if len(lines) > limit * 3:  # Rough limit with context
            lines = lines[:limit * 3]

        total_hint = f" (showing from result {offset + 1})" if offset > 0 else ""
        return ToolResult(content="\n".join(lines) + total_hint)

    async def _python_search(
        self, pattern: str, search_path: str, file_glob: str | None,
        output_mode: str, ctx_lines: int, limit: int, offset: int
    ) -> ToolResult:
        """Fallback Python regex search."""
        try:
            regex = re.compile(pattern, re.IGNORECASE)
        except re.error as e:
            return ToolResult(content=f"Invalid regex: {e}", is_error=True)

        results = []
        files_searched = 0

        if os.path.isfile(search_path):
            files_to_search = [search_path]
        else:
            files_to_search = []
            try:
                for root, dirs, files in os.walk(search_path):
                    dirs[:] = [d for d in dirs if not d.startswith('.')]
                    for fname in files:
                        if file_glob and not fnmatch.fnmatch(fname, file_glob):
                            continue
                        full_path = os.path.join(root, fname)
                        if _is_binary(full_path):
                            continue
                        files_to_search.append(full_path)
            except PermissionError as e:
                return ToolResult(content=f"Permission denied: {e}", is_error=True)

        for filepath in files_to_search:
            files_searched += 1
            try:
                with open(filepath, "r", errors="replace") as f:
                    lines = f.readlines()
            except Exception:
                continue

            file_matches = []
            for i, line in enumerate(lines):
                if regex.search(line):
                    if output_mode == "files_only":
                        rel = os.path.relpath(filepath, search_path)
                        results.append(rel)
                        break
                    elif output_mode == "count":
                        file_matches.append(line)
                    else:
                        # Content mode with optional context
                        ctx_start = max(0, i - ctx_lines)
                        ctx_end = min(len(lines), i + ctx_lines + 1)
                        rel = os.path.relpath(filepath, search_path)
                        for ci in range(ctx_start, ctx_end):
                            prefix = f"{rel}:{ci + 1}:"
                            results.append(f"{prefix}{lines[ci].rstrip()}")

            if output_mode == "count" and file_matches:
                rel = os.path.relpath(filepath, search_path)
                results.append(f"{rel}:{len(file_matches)}")

            if len(results) >= offset + limit:
                break

        if not results:
            return ToolResult(content=f"No matches for '{pattern}' in {search_path}")

        # Apply pagination
        if output_mode != "files_only":
            total = len(results)
            results = results[offset:offset + limit]
            if total > offset + limit:
                results.append(f"... ({total - offset - limit} more results, use offset={offset + limit})")

        return ToolResult(content="\n".join(results))


# =========================================================================
# 5. ListDirectoryTool
# =========================================================================

class ListDirectoryTool(Tool):
    """List directory contents with sorting and filtering."""

    def name(self) -> str:
        return "list_directory"

    def description(self) -> str:
        return (
            "List directory contents with details. Supports sorting by name/time/size "
            "and filtering by pattern. Results show permissions, size, and modification time."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Directory path to list (default: current directory)",
                    "default": ".",
                },
                "pattern": {
                    "type": "string",
                    "description": "Glob pattern to filter entries (e.g. '*.py')",
                },
                "sort_by": {
                    "type": "string",
                    "enum": ["name", "time", "size"],
                    "description": "Sort entries by: name (default), time (newest first), size (largest first)",
                    "default": "name",
                },
                "show_hidden": {
                    "type": "boolean",
                    "description": "Include hidden files (starting with .). Default: false",
                    "default": False,
                },
                "recursive": {
                    "type": "boolean",
                    "description": "List recursively (default: false). Max depth 3.",
                    "default": False,
                },
            },
            "required": [],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        path = _safe_resolve_path(args.get("path", "."))
        pattern = args.get("pattern")
        sort_by = args.get("sort_by", "name")
        show_hidden = args.get("show_hidden", False)
        recursive = args.get("recursive", False)

        if not os.path.exists(path):
            return ToolResult(content=f"Path not found: {path}", is_error=True)

        if not os.path.isdir(path):
            # Show single file info
            return ToolResult(content=self._format_file(path, path))

        entries = []
        try:
            if recursive:
                for root, dirs, files in os.walk(path):
                    # Depth limit
                    depth = root[len(path):].count(os.sep)
                    if depth >= 3:
                        dirs.clear()
                        continue
                    if not show_hidden:
                        dirs[:] = [d for d in dirs if not d.startswith('.')]
                        files = [f for f in files if not f.startswith('.')]
                    for fname in files:
                        full = os.path.join(root, fname)
                        rel = os.path.relpath(full, path)
                        if pattern and not fnmatch.fnmatch(fname, pattern):
                            continue
                        entries.append(full)
                    for dname in dirs:
                        full = os.path.join(root, dname)
                        rel = os.path.relpath(full, path)
                        if pattern and not fnmatch.fnmatch(dname, pattern):
                            continue
                        entries.append(full)
            else:
                items = os.listdir(path)
                if not show_hidden:
                    items = [i for i in items if not i.startswith('.')]
                if pattern:
                    items = [i for i in items if fnmatch.fnmatch(i, pattern)]
                entries = [os.path.join(path, item) for item in items]
        except PermissionError:
            return ToolResult(content=f"Permission denied: {path}", is_error=True)

        if not entries:
            return ToolResult(content=f"Directory empty or no matches: {path}")

        # Sort
        try:
            if sort_by == "time":
                entries.sort(key=lambda e: os.path.getmtime(e), reverse=True)
            elif sort_by == "size":
                entries.sort(key=lambda e: os.path.getsize(e) if os.path.isfile(e) else 0, reverse=True)
            else:
                entries.sort(key=lambda e: os.path.basename(e).lower())
        except OSError:
            pass

        # Format output
        lines = [f"Directory: {path} ({len(entries)} entries)\n"]
        for entry in entries:
            lines.append(self._format_file(entry, path))

        output = "\n".join(lines)
        if len(output) > MAX_READ_CHARS:
            output = output[:MAX_READ_CHARS] + f"\n... (truncated, {len(entries)} total entries)"

        return ToolResult(content=output)

    def _format_file(self, filepath: str, base_path: str) -> str:
        """Format a single file entry."""
        try:
            st = os.stat(filepath)
            is_dir = stat.S_ISDIR(st.st_mode)
            size = "-" if is_dir else _format_size(st.st_size)
            perms = stat.filemode(st.st_mode)
            mtime = time.strftime("%Y-%m-%d %H:%M", time.localtime(st.st_mtime))
            rel = os.path.relpath(filepath, base_path)
            suffix = "/" if is_dir else ""
            return f"  {perms}  {size:>8s}  {mtime}  {rel}{suffix}"
        except OSError:
            return f"  ???  {os.path.basename(filepath)}"
