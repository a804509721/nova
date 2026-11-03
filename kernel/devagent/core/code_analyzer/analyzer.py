"""Main code analyzer - orchestrates language-specific extractors."""
import os
from pathlib import Path
from typing import Optional
from .languages.base import Symbol, SymbolKind
from .languages.python import PythonExtractor
from .languages.javascript import JavaScriptExtractor, TypeScriptExtractor
from .languages.go import GoExtractor
from .languages.rust import RustExtractor
from .languages.java import JavaExtractor
from .languages.c_cpp import CExtractor, CppExtractor
from .languages.simple import RubyExtractor, PhpExtractor, ShellExtractor, SqlExtractor
from .dependency_graph import DependencyGraph


class CodeAnalyzer:
    """Multi-language code analyzer with symbol extraction and dependency analysis."""

    def __init__(self):
        self._extractors = {}
        self._register_default_extractors()

    def _register_default_extractors(self):
        extractors = [
            PythonExtractor(), JavaScriptExtractor(), TypeScriptExtractor(),
            GoExtractor(), RustExtractor(), JavaExtractor(),
            CExtractor(), CppExtractor(), RubyExtractor(),
            PhpExtractor(), ShellExtractor(), SqlExtractor(),
        ]
        for ext in extractors:
            for fext in ext.file_extensions:
                self._extractors[fext] = ext

    def register_extractor(self, extractor):
        """Register a custom language extractor."""
        for fext in extractor.file_extensions:
            self._extractors[fext] = extractor

    def get_extractor(self, file_path: str):
        """Get the appropriate extractor for a file."""
        for ext, extractor in self._extractors.items():
            if file_path.endswith(ext):
                return extractor
        return None

    def analyze_file(self, file_path: str) -> list[Symbol]:
        """Analyze a single file and extract symbols."""
        extractor = self.get_extractor(file_path)
        if not extractor:
            return []
        try:
            with open(file_path, "r", encoding="utf-8", errors="replace") as f:
                source = f.read()
        except (IOError, OSError):
            return []
        symbols = extractor.extract_symbols(source, file_path)
        for s in symbols:
            s.file_path = file_path
        return symbols

    def analyze_directory(self, dir_path: str, exclude_patterns: list[str] = None) -> dict[str, list[Symbol]]:
        """Analyze all files in a directory."""
        exclude = exclude_patterns or ["__pycache__", "node_modules", ".git", ".venv", "venv", "dist", "build", ".tox"]
        result = {}
        for root, dirs, files in os.walk(dir_path):
            dirs[:] = [d for d in dirs if d not in exclude]
            for f in files:
                fpath = os.path.join(root, f)
                symbols = self.analyze_file(fpath)
                if symbols:
                    result[fpath] = symbols
        return result

    def get_symbols_map(self, dir_path: str) -> dict[str, Symbol]:
        """Get a flat map of all symbols in a directory, keyed by qualified name."""
        all_symbols = self.analyze_directory(dir_path)
        symbol_map = {}
        for fpath, symbols in all_symbols.items():
            for s in symbols:
                symbol_map[s.qualified_name] = s
        return symbol_map

    def find_symbol(self, dir_path: str, name: str) -> Optional[Symbol]:
        """Find a specific symbol by name in a directory."""
        symbol_map = self.get_symbols_map(dir_path)
        # Try exact match first
        if name in symbol_map:
            return symbol_map[name]
        # Try partial match
        for qname, sym in symbol_map.items():
            if sym.name == name or qname.endswith(f".{name}"):
                return sym
        return None

    def build_dependency_graph(self, dir_path: str) -> DependencyGraph:
        """Build a dependency graph for all files in a directory.

        原实现直接 graph.add_dependency(fpath, imp)，而 imp 是模块名（如 "lib"），
        导致图里存的是「文件 → 模块名」，按文件路径查 dependents 永远为空。
        这里先把 import 解析成本项目内的真实文件路径再建边。
        """
        graph = DependencyGraph()

        all_files = []
        for root, dirs, files in os.walk(dir_path):
            dirs[:] = [d for d in dirs if d not in ["__pycache__", "node_modules", ".git", ".venv"]]
            for f in files:
                all_files.append(os.path.join(root, f))

        index = self._build_module_index(dir_path, all_files)

        for fpath in all_files:
            extractor = self.get_extractor(fpath)
            if not extractor:
                continue
            try:
                with open(fpath, "r", encoding="utf-8", errors="replace") as fh:
                    source = fh.read()
            except (IOError, OSError):
                continue
            for imp in extractor.extract_imports(source):
                target = self._resolve_import(imp, fpath, index)
                if target and os.path.normcase(target) != os.path.normcase(fpath):
                    graph.add_dependency(fpath, target)
        return graph

    _CODE_EXTS = (".py", ".jsx", ".tsx", ".js", ".ts", ".go", ".java", ".rs")

    def _build_module_index(self, root: str, files: list[str]) -> dict[str, str]:
        """建立「模块名 → 文件路径」索引，后缀多种写法都注册，提高命中率。"""
        index: dict[str, str] = {}
        for f in files:
            ext = os.path.splitext(f)[1].lower()
            if ext not in self._CODE_EXTS:
                continue
            rel = os.path.relpath(f, root).replace("\\", "/")
            stem = rel
            for e in self._CODE_EXTS:
                if stem.endswith(e):
                    stem = stem[: -len(e)]
                    break
            if stem.endswith("/__init__"):
                stem = stem[: -len("/__init__")]
            elif stem.endswith("/index"):
                stem = stem[: -len("/index")]
            parts = [p for p in stem.split("/") if p]
            for i in range(len(parts)):
                tail = parts[i:]
                index.setdefault(".".join(tail), f)
                index.setdefault("/".join(tail), f)
        return index

    def _resolve_import(self, imp: str, source_file: str, index: dict[str, str]) -> Optional[str]:
        """把一条 import 语句的目标解析成本项目内的文件路径。"""
        if not imp:
            return None
        name = imp.strip()

        # 相对导入：./x  ../x（JS/TS 常见）
        if name.startswith("."):
            base = os.path.dirname(source_file)
            target = os.path.normpath(os.path.join(base, name))
            candidates = [target]
            for e in self._CODE_EXTS:
                candidates.append(target + e)
            for idx in ("index.js", "index.ts", "index.jsx", "index.tsx", "__init__.py"):
                candidates.append(os.path.join(target, idx))
            for c in candidates:
                if os.path.isfile(c):
                    return c

        clean = name.split(" as ")[0].strip().strip("'\"")

        # 依次尝试：完整名 → 逐段截断（com.foo.Bar 找不到就退到 foo.Bar、Bar）
        parts = clean.replace("/", ".").split(".")
        for i in range(len(parts)):
            key = ".".join(parts[i:])
            hit = index.get(key) or index.get(key.replace(".", "/"))
            if hit:
                return hit
        return None

    def get_file_summary(self, file_path: str) -> dict:
        """Get a summary of a file's symbols."""
        symbols = self.analyze_file(file_path)
        summary = {
            "file": file_path,
            "language": symbols[0].language if symbols else "unknown",
            "total_symbols": len(symbols),
            "by_kind": {},
            "functions": [],
            "classes": [],
            "imports": [],
        }
        for s in symbols:
            kind = s.kind.value
            summary["by_kind"][kind] = summary["by_kind"].get(kind, 0) + 1
            if s.kind == SymbolKind.FUNCTION:
                summary["functions"].append({"name": s.name, "line": s.line, "signature": s.signature})
            elif s.kind == SymbolKind.CLASS:
                summary["classes"].append({"name": s.name, "line": s.line})
            elif s.kind == SymbolKind.IMPORT:
                summary["imports"].append(s.name)
        return summary
