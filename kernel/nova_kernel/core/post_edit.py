"""编辑后校验 — 把 code_agent 的验证能力接进 agent 主链路。

原版 nova_kernel 里 code_agent 是一座孤岛：`CodeAgentPipeline` 本身能跑，
但 `agent_loop` 从不调用它，所以日常对话里改完文件没有任何校验，
"会自己验证"只是一个说法。

这里做一个薄适配层，只挑在对话里跑得起的两项：

1. 语法校验（毫秒级）：.py → py_compile，.js → node --check
2. 影响面分析（秒级）：改动文件的下游依赖、受影响的测试、风险等级

刻意不调 `pipeline.validate_after_edit`：
- 它会跑全量构建（Maven 一次几分钟），对话里不能接受
- 它会调格式化器**原地改写用户文件**，这在检查环节是越界

完整构建留给显式调用（`run_build=True`），由上层决定什么时候付这个成本。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field
from typing import Optional

logger = logging.getLogger(__name__)

# 只对这些后缀做语法级校验
_PY_EXT = {".py", ".pyw"}
_JS_EXT = {".js", ".mjs", ".cjs"}
# 语言级诊断覆盖面（G4-D）：Python 走 ruff，TS 走 tsc --noEmit。JS 没有便宜的
# 语言级检查（eslint 依赖项目配置），刻意不做——诊断不能变成新的故障点。
_TS_EXT = {".ts", ".tsx", ".mts", ".cts"}
_DIAG_TIMEOUT = 20      # ruff 单文件超时（秒）
_TSC_TIMEOUT = 45       # tsc 是全项目检查，允许慢一些（秒）


@dataclass
class VerifyResult:
    """一次编辑后校验的结论。"""

    checked_files: list[str] = field(default_factory=list)
    syntax_errors: list[str] = field(default_factory=list)
    lang_errors: list[str] = field(default_factory=list)
    affected_files: list[str] = field(default_factory=list)
    affected_tests: list[str] = field(default_factory=list)
    entry_files: list[str] = field(default_factory=list)
    risk_level: str = "low"
    build: Optional[dict] = None
    skipped_reason: str = ""

    @property
    def ok(self) -> bool:
        return not self.syntax_errors

    def to_tool_text(self) -> str:
        """压成一段给模型看的文本，塞在工具结果后面。太长会污染上下文。"""
        parts: list[str] = []

        if self.syntax_errors:
            parts.append("[校验] 语法错误（必须修）：")
            for e in self.syntax_errors[:5]:
                parts.append(f"  - {e}")
        elif self.checked_files:
            parts.append(f"[校验] 语法通过：{', '.join(self.checked_files[:5])}")

        if self.lang_errors:
            parts.append("[校验] 语言诊断（应修）：")
            for e in self.lang_errors[:5]:
                parts.append(f"  - {e}")

        if self.build is not None:
            b = self.build
            if b.get("success"):
                parts.append("[校验] 构建通过")
            else:
                parts.append(f"[校验] 构建失败：{(b.get('stderr') or b.get('stdout') or '')[:400]}")

        if self.affected_files:
            parts.append(f"[影响面] 下游文件 {len(self.affected_files)} 个："
                         f"{', '.join(self.affected_files[:8])}"
                         + ("…" if len(self.affected_files) > 8 else ""))
        if self.affected_tests:
            parts.append(f"[影响面] 相关测试：{', '.join(self.affected_tests[:5])}")
        if self.entry_files:
            parts.append("[影响面] 波及入口（改完必须确认还能启动）："
                         f"{', '.join(self.entry_files[:5])}")
        if self.risk_level in ("high", "critical"):
            parts.append(f"[影响面] 风险等级：{self.risk_level}")

        return "\n".join(parts)


class EditVerifier:
    """写文件类工具执行成功后的校验器。"""

    def __init__(self, project_root: str, enabled: bool = True, analyze_impact: bool = True):
        self.project_root = os.path.abspath(project_root)
        self.enabled = enabled
        self.analyze_impact = analyze_impact
        # 语言级诊断开关（G4-D）：默认开，NOVA_LANG_DIAG=0 关。缺工具（ruff/tsc）
        # 时每个检查自己静默降级——「没装」和「关掉」都不是错误。
        self.lang_diag_enabled = (
            os.environ.get("NOVA_LANG_DIAG", "1").strip().lower()
            not in ("0", "false", "no", "off")
        )
        self._analyzer = None
        # 同一文件同一份内容只校验一次，避免 agent 反复微调时重复跑
        self._seen: set[str] = set()

    # ── 语法校验 ──────────────────────────────────────────────
    def _syntax_check(self, path: str) -> Optional[str]:
        ext = os.path.splitext(path)[1].lower()
        if ext in _PY_EXT:
            return self._py_compile(path)
        if ext in _JS_EXT:
            return self._node_check(path)
        return None

    def _py_compile(self, path: str) -> Optional[str]:
        started = time.time()
        try:
            rc = subprocess.run(
                [sys.executable, "-m", "py_compile", path],
                capture_output=True, timeout=30, stdin=subprocess.DEVNULL,
            )
            logger.info("py_compile 用时 %.2fs rc=%s", time.time() - started, rc.returncode)
            if rc.returncode == 0:
                return None
            raw = rc.stderr or rc.stdout or b""
            for enc in ("utf-8", "gbk", "cp936"):
                try:
                    text = raw.decode(enc)
                    break
                except (UnicodeDecodeError, LookupError):
                    continue
            else:
                text = raw.decode("utf-8", errors="replace")
            return f"{os.path.basename(path)}: {_last_lines(text, 6)}"
        except subprocess.TimeoutExpired:
            return f"{os.path.basename(path)}: 语法检查超时"
        except Exception as e:
            logger.debug("py_compile 失败 %s: %s", path, e)
            return None

    def _node_check(self, path: str) -> Optional[str]:
        node = shutil.which("node")
        if not node:
            return None
        try:
            r = subprocess.run([node, "--check", path], capture_output=True,
                               timeout=30, stdin=subprocess.DEVNULL)
            if r.returncode == 0:
                return None
            raw = r.stderr or r.stdout or b""
            text = raw.decode("utf-8", errors="replace")
            return f"{os.path.basename(path)}: {_last_lines(text, 6)}"
        except Exception as e:
            logger.debug("node --check 失败 %s: %s", path, e)
            return None

    # ── 语言级诊断（比语法校验深一层：类型 / 静态检查，G4-D）──
    def _lang_check(self, path: str) -> Optional[list[str]]:
        """语言级诊断入口。缺工具 / 未启用 / 超时一律返回 None。"""
        if not self.lang_diag_enabled:
            return None
        ext = os.path.splitext(path)[1].lower()
        if ext in _PY_EXT:
            return self._ruff_check(path)
        if ext in _TS_EXT:
            return self._tsc_check(path)
        return None

    def _ruff_check(self, path: str) -> Optional[list[str]]:
        ruff = shutil.which("ruff")
        if not ruff:
            return None
        try:
            r = subprocess.run(
                [ruff, "check", path],
                capture_output=True, timeout=_DIAG_TIMEOUT, stdin=subprocess.DEVNULL,
            )
        except Exception as e:
            logger.debug("ruff 失败 %s: %s", path, e)
            return None
        # 退出码：0=干净，1=有发现；其它（2+）是工具/配置自身故障，不当代码问题报。
        if r.returncode not in (0, 1):
            return None
        if r.returncode == 0:
            return None
        raw = (r.stdout or b"") + (r.stderr or b"")
        text = raw.decode("utf-8", errors="replace")
        hits = []
        for ln in text.splitlines():
            ln = ln.strip()
            if not ln or ln.startswith(("Found", "warning:")):
                continue  # 汇总行/工具警告不进诊断
            hits.append(ln[:300])
            if len(hits) >= 5:
                break
        return hits or None

    def _tsc_check(self, path: str) -> Optional[list[str]]:
        # 只在项目真的用 TypeScript 时才跑：tsconfig.json + 本地 typescript。
        # 没有就静默跳过——绝不为诊断下载依赖、绝不跑全局 npx。
        tsconfig = os.path.join(self.project_root, "tsconfig.json")
        if not os.path.isfile(tsconfig):
            return None
        node = shutil.which("node")
        tsc_js = os.path.join(self.project_root, "node_modules", "typescript", "bin", "tsc")
        if not node or not os.path.isfile(tsc_js):
            return None
        try:
            r = subprocess.run(
                [node, tsc_js, "--noEmit", "--pretty", "false"],
                capture_output=True, timeout=_TSC_TIMEOUT, cwd=self.project_root,
                stdin=subprocess.DEVNULL,
            )
        except Exception as e:
            logger.debug("tsc 失败 %s: %s", path, e)
            return None
        raw = (r.stdout or b"") + (r.stderr or b"")
        text = raw.decode("utf-8", errors="replace")
        # tsc 报的是全项目错误，只挑与本次被编辑文件相关的行，其余不进上下文。
        rel = os.path.normcase(os.path.normpath(os.path.relpath(path, self.project_root)))
        hits = []
        for ln in text.splitlines():
            ln = ln.strip()
            if "(" not in ln or ": error" not in ln:
                continue
            file_part = os.path.normcase(os.path.normpath(ln.split("(", 1)[0]))
            if file_part == rel:
                hits.append(ln[:300])
                if len(hits) >= 5:
                    break
        return hits or None

    # ── 影响面 ────────────────────────────────────────────────
    def _impact(self, paths: list[str]) -> dict:
        try:
            from nova_kernel.core.code_agent.impact_analyzer import Edit, ImpactAnalyzer

            if self._analyzer is None:
                self._analyzer = ImpactAnalyzer(self.project_root)
            edits = [Edit(file_path=p, line_start=1, line_end=10 ** 9) for p in paths]
            report = self._analyzer.analyze_edits(edits)
            return report.to_dict()
        except Exception as e:
            logger.debug("影响面分析失败: %s", e)
            return {}

    # ── 完整构建（默认关闭）────────────────────────────────────
    def _build(self, paths: list[str]) -> dict:
        try:
            from nova_kernel.core.code_agent.build_validator import BuildValidationManager

            mgr = BuildValidationManager()
            res = mgr.validate_build_after_edit(paths, self.project_root)
            return res.to_dict()
        except Exception as e:
            logger.debug("构建校验失败: %s", e)
            return {"success": False, "stderr": str(e)}

    # ── 对外入口 ──────────────────────────────────────────────
    async def verify(self, paths: list[str], run_build: bool = False) -> Optional[VerifyResult]:
        """校验一组刚被改写的文件。返回 None 表示没什么可说的。"""
        if not self.enabled or not paths:
            return None

        abs_paths, rel_paths = [], []
        for p in paths:
            ap = p if os.path.isabs(p) else os.path.join(self.project_root, p)
            ap = os.path.abspath(ap)
            if not os.path.exists(ap):
                continue
            rel = os.path.relpath(ap, self.project_root)
            key = f"{rel}:{os.path.getmtime(ap)}:{os.path.getsize(ap)}"
            if key in self._seen:
                continue
            self._seen.add(key)
            abs_paths.append(ap)
            rel_paths.append(rel)

        if not abs_paths:
            return None

        result = VerifyResult()

        loop = asyncio.get_event_loop()
        for ap in abs_paths:
            err = await loop.run_in_executor(None, self._syntax_check, ap)
            name = os.path.relpath(ap, self.project_root)
            if err:
                result.syntax_errors.append(err)
            elif os.path.splitext(ap)[1].lower() in (_PY_EXT | _JS_EXT):
                result.checked_files.append(name)

        # 语言级诊断（G4-D）：语法干净才值得查类型/静态问题；逐文件跑，缺工具自动跳过。
        if self.lang_diag_enabled and not result.syntax_errors:
            for ap in abs_paths:
                if os.path.splitext(ap)[1].lower() not in (_PY_EXT | _TS_EXT):
                    continue
                errs = await loop.run_in_executor(None, self._lang_check, ap)
                if errs:
                    result.lang_errors.extend(errs)

        if self.analyze_impact and not result.syntax_errors:
            info = await loop.run_in_executor(None, self._impact, rel_paths)
            if info:
                result.affected_files = [
                    f for f in info.get("affected_files", [])
                    if f not in rel_paths
                ]
                result.affected_tests = info.get("affected_tests", [])
                result.entry_files = info.get("entry_files", [])
                result.risk_level = info.get("risk_level", "low")

        if run_build:
            result.build = await loop.run_in_executor(None, self._build, abs_paths)

        if not (result.syntax_errors or result.lang_errors or result.checked_files
                or result.affected_files or result.affected_tests
                or result.entry_files or result.build):
            return None
        return result


def _last_lines(text: str, n: int) -> str:
    lines = [ln for ln in text.strip().splitlines() if ln.strip()]
    return " | ".join(lines[-n:])[:400]


def parse_edited_paths(tool_name: str, args: dict) -> list[str]:
    """从工具调用参数里取出被改写的文件路径。

    只认写操作。读类工具不需要校验。
    """
    if tool_name not in {"write_file", "patch_file", "multi_edit", "apply_patch"}:
        return []
    path = args.get("path") or args.get("file_path") or ""
    return [path] if path else []


__all__ = ["EditVerifier", "VerifyResult", "parse_edited_paths"]
