"""Impact analysis - track code impact of edits.

原来这层完全空转：CodeAnalyzer 给 Symbol.file_path 存的是绝对路径
（且正反斜杠混用），ImpactAnalyzer 拿用户传入的相对路径去 == 比较，
永远不相等，于是受影响文件、受影响符号、相关测试、接口变更全是空。

这里统一做路径归一化，建立「归一化路径 → 符号」索引，不再做字符串裸比较。
"""
import os
import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Optional

from ..code_analyzer import CodeAnalyzer, Symbol, SymbolKind


class RiskLevel(Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


@dataclass
class Edit:
    file_path: str
    line_start: int
    line_end: int
    before: str = ""
    after: str = ""
    edit_type: str = "modify"  # modify, add, delete


@dataclass
class ImpactReport:
    affected_files: list[str] = field(default_factory=list)
    affected_symbols: list[dict] = field(default_factory=list)
    affected_tests: list[str] = field(default_factory=list)
    interface_changes: list[dict] = field(default_factory=list)
    risk_level: RiskLevel = RiskLevel.LOW
    recommendations: list[str] = field(default_factory=list)
    summary: str = ""

    def to_dict(self) -> dict:
        return {
            "affected_files": self.affected_files,
            "affected_symbols": self.affected_symbols,
            "affected_tests": self.affected_tests,
            "interface_changes": self.interface_changes,
            "risk_level": self.risk_level.value,
            "recommendations": self.recommendations,
            "summary": self.summary
        }


def _norm_path(p: str, root: str) -> str:
    """把相对 / 绝对 / 正反斜杠混用的路径统一成可比较的规范形式。

    不用 normcase：Windows 上它会把盘符到文件名整体转小写，
    而依赖图和符号表里的 key 保持原始大小写，反而制造第二次对不上。
    大小写差异交给调用方用 lower 兜底。
    """
    if not p:
        return ""
    if not os.path.isabs(p):
        p = os.path.join(root, p)
    try:
        return os.path.normpath(os.path.abspath(p))
    except Exception:
        return p


class ImpactAnalyzer:
    """Analyze the impact of code edits."""

    def __init__(self, project_root: str = "."):
        self.project_root = os.path.abspath(project_root)
        self._analyzer = CodeAnalyzer()
        self._symbol_map: dict[str, Symbol] = {}
        self._by_file: dict[str, list[Symbol]] = {}
        self._by_file_lower: dict[str, list[Symbol]] = {}
        self._dep_graph = None
        self._initialized = False

    def _ensure_initialized(self):
        if self._initialized:
            return
        raw = self._analyzer.get_symbols_map(self.project_root)
        self._symbol_map = raw
        self._by_file = {}
        self._by_file_lower = {}
        for sym in raw.values():
            key = _norm_path(getattr(sym, "file_path", ""), self.project_root)
            self._by_file.setdefault(key, []).append(sym)
            self._by_file_lower.setdefault(key.lower(), []).append(sym)
        try:
            self._dep_graph = self._analyzer.build_dependency_graph(self.project_root)
        except Exception:
            self._dep_graph = None
        self._initialized = True

    def refresh(self):
        """改动后重新建立索引（否则会拿旧符号表判断新代码）。"""
        self._initialized = False
        self._ensure_initialized()

    def _relative(self, path: str) -> str:
        try:
            return os.path.relpath(path, self.project_root).replace("\\", "/")
        except Exception:
            return path

    def analyze_edits(self, edits: list[Edit]) -> ImpactReport:
        """Analyze the impact of a list of edits."""
        self._ensure_initialized()
        report = ImpactReport()

        for edit in edits:
            self._analyze_single_edit(edit, report)

        # 对外统一给相对路径，便于模型阅读和用户核对
        report.affected_files = [self._relative(f) for f in report.affected_files]

        # 被编辑文件本身也要参与找测试：只改 lib.py 时，
        # 若只拿 affected_files（依赖它的文件）去找，会漏掉 tests/test_lib.py
        test_targets = list(report.affected_files)
        for e in edits:
            rel = self._relative(_norm_path(e.file_path, self.project_root))
            if rel not in test_targets:
                test_targets.append(rel)
        report.affected_tests = self._find_tests(test_targets)
        report.risk_level = self._assess_risk(report)
        report.recommendations = self._generate_recommendations(report)
        report.summary = self._generate_summary(report)

        return report

    def _analyze_single_edit(self, edit: Edit, report: ImpactReport):
        """Analyze a single edit's impact."""
        target = _norm_path(edit.file_path, self.project_root)
        file_symbols = (self._by_file.get(target)
                        or self._by_file_lower.get(target.lower())
                        or [])

        # 行范围命中
        affected = [
            s for s in file_symbols
            if s.line <= edit.line_end and (s.end_line or s.line) >= edit.line_start
        ]
        # 行范围没命中（例如只改了一行注释），退化为整文件符号，
        # 否则会出现"改了函数却报 0 影响"
        if not affected:
            affected = file_symbols

        for sym in affected:
            report.affected_symbols.append({
                "name": sym.qualified_name,
                "kind": sym.kind.value,
                "file": self._relative(_norm_path(getattr(sym, "file_path", ""), self.project_root)),
                "line": sym.line
            })

            if sym.kind in (SymbolKind.FUNCTION, SymbolKind.CLASS, SymbolKind.METHOD):
                if edit.edit_type == "delete":
                    report.interface_changes.append({
                        "type": "removed",
                        "symbol": sym.qualified_name,
                        "file": self._relative(_norm_path(getattr(sym, "file_path", ""), self.project_root))
                    })
                elif self._is_signature_changed(edit):
                    report.interface_changes.append({
                        "type": "signature_changed",
                        "symbol": sym.qualified_name,
                        "file": self._relative(_norm_path(getattr(sym, "file_path", ""), self.project_root))
                    })

        # 依赖它的文件：依赖图用绝对路径建图，这里按多种形式都试一遍
        if self._dep_graph:
            dependents = set()
            for candidate in (target, target.lower(), edit.file_path,
                              self._relative(target)):
                try:
                    got = self._dep_graph.get_dependents(candidate)
                    if got:
                        dependents |= set(got)
                except Exception:
                    continue

            for dep in dependents:
                dep_norm = _norm_path(dep, self.project_root)
                if dep_norm == target:
                    continue
                if dep_norm not in report.affected_files:
                    report.affected_files.append(dep_norm)

    def _is_signature_changed(self, edit: Edit) -> bool:
        """Check if an edit changes a function/method signature."""
        if not edit.before or not edit.after:
            return False
        before_lines = edit.before.split("\n")
        after_lines = edit.after.split("\n")
        for bl in before_lines:
            if re.match(r"\s*(?:def|function|class|pub fn|fn|public|private|protected)\s+", bl):
                for al in after_lines:
                    if re.match(r"\s*(?:def|function|class|pub fn|fn|public|private|protected)\s+", al):
                        return bl.strip() != al.strip()
        return False

    def _find_tests(self, affected_files: list[str]) -> list[str]:
        """Find test files related to affected files."""
        tests = set()
        root = self.project_root

        for fpath in affected_files:
            abs_path = fpath if os.path.isabs(fpath) else os.path.join(root, fpath)
            d = os.path.dirname(abs_path)
            base = os.path.basename(abs_path)
            stem, ext = os.path.splitext(base)

            candidates = []
            if ext == ".py":
                candidates += [
                    os.path.join(d, f"{stem}_test.py"),
                    os.path.join(d, f"test_{stem}.py"),
                ]
            elif ext in (".js", ".jsx", ".mjs", ".cjs"):
                candidates += [
                    os.path.join(d, f"{stem}.test.js"),
                    os.path.join(d, f"{stem}.spec.js"),
                    os.path.join(d, f"__tests__", f"{stem}.test.js"),
                ]
            elif ext in (".ts", ".tsx"):
                candidates += [
                    os.path.join(d, f"{stem}.test.ts"),
                    os.path.join(d, f"{stem}.spec.ts"),
                    os.path.join(d, "__tests__", f"{stem}.test.ts"),
                ]
            elif ext == ".go":
                candidates += [os.path.join(d, f"{stem}_test.go")]

            # 项目根及各层 tests/ 目录（原实现算出来的相对路径是按进程 cwd 找的，
            # 一旦 cwd 不是项目根就永远找不到）
            for tdir in ("tests", "test", "src/test", "src/tests"):
                candidates += [
                    os.path.join(root, tdir, f"test_{stem}{ext}"),
                    os.path.join(root, tdir, f"{stem}_test{ext}"),
                    os.path.join(root, tdir, f"{stem}.test{ext}"),
                ]
            parent_test = os.path.join(os.path.dirname(d), "tests")
            candidates += [
                os.path.join(parent_test, f"test_{stem}{ext}"),
                os.path.join(parent_test, f"{stem}_test{ext}"),
            ]

            for c in candidates:
                if os.path.exists(c):
                    tests.add(self._relative(os.path.normpath(c)))

            if "test" in base.lower():
                tests.add(self._relative(os.path.normpath(abs_path)))

        return sorted(tests)

    def _assess_risk(self, report: ImpactReport) -> RiskLevel:
        """Assess the risk level of changes."""
        if report.interface_changes:
            return RiskLevel.HIGH
        if len(report.affected_files) > 5:
            return RiskLevel.HIGH
        if len(report.affected_symbols) > 3:
            return RiskLevel.MEDIUM
        if report.affected_tests:
            return RiskLevel.MEDIUM
        return RiskLevel.LOW

    def _generate_recommendations(self, report: ImpactReport) -> list[str]:
        """Generate recommendations based on impact analysis."""
        recs = []
        if report.interface_changes:
            recs.append("Interface changes detected - ensure all callers are updated")
        if report.affected_tests:
            recs.append(f"Run {len(report.affected_tests)} related test file(s)")
        if len(report.affected_files) > 3:
            recs.append("Many files affected - consider breaking changes into smaller commits")
        if report.risk_level == RiskLevel.HIGH:
            recs.append("High-risk change - consider code review before merging")
        return recs

    def _generate_summary(self, report: ImpactReport) -> str:
        """Generate a human-readable summary."""
        parts = []
        parts.append(f"Risk: {report.risk_level.value.upper()}")
        parts.append(f"Affected: {len(report.affected_files)} files, {len(report.affected_symbols)} symbols")
        if report.interface_changes:
            parts.append(f"Interface changes: {len(report.interface_changes)}")
        if report.affected_tests:
            parts.append(f"Related tests: {len(report.affected_tests)}")
        return " | ".join(parts)

    def get_impact_prompt(self, report: ImpactReport) -> str:
        """Generate a prompt for LLM about the impact."""
        if report.risk_level == RiskLevel.LOW:
            return ""
        return (
            f"Impact analysis: {report.summary}\n"
            f"Recommendations:\n" +
            "\n".join(f"- {r}" for r in report.recommendations)
        )
