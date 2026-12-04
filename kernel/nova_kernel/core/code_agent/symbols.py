"""符号级查询：按符号而不是字面找定义和引用。

grep 一个名字会把注释里提到它的、docstring 里举例的、同名局部变量全算成"引用"。
这里用 AST 走一遍：定义从语法树收，引用只看 `Name` / `Attribute` 节点，注释和
字符串天然被排除。

有 pyright 语言服务器时（`lsp.py`）优先走 LSP，能给出跨模块的真实绑定；没有就
退回 AST —— 离线可用，精度差一档但不会被 grep 的噪声骗。

CLI:
    python -m nova_kernel.core.code_agent.symbols <name> [--refs] [--root .] [--json]
"""

from __future__ import annotations

import argparse
import ast
import importlib.util
import json
import os
import sys
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

SKIP_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
    ".mypy_cache", ".pytest_cache", ".ruff_cache", "dist", "build", ".tox",
}
MAX_FILE_BYTES = 2 * 1024 * 1024


@dataclass
class Occurrence:
    file: str
    line: int
    col: int
    text: str
    kind: str  # definition | reference

    def to_dict(self) -> dict[str, Any]:
        return {"file": self.file, "line": self.line, "col": self.col,
                "text": self.text, "kind": self.kind}


@dataclass
class QueryResult:
    name: str
    backend: str  # "lsp" | "ast"
    definitions: list[Occurrence] = field(default_factory=list)
    references: list[Occurrence] = field(default_factory=list)
    note: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "backend": self.backend,
                "definitions": [d.to_dict() for d in self.definitions],
                "references": [r.to_dict() for r in self.references],
                "note": self.note}


def iter_python_files(root: str) -> Iterable[str]:
    root = os.path.abspath(root)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for fn in sorted(filenames):
            if not fn.endswith(".py"):
                continue
            path = os.path.join(dirpath, fn)
            try:
                if os.path.getsize(path) > MAX_FILE_BYTES:
                    continue
            except OSError:
                continue
            yield path


def _parse(path: str) -> Optional[ast.AST]:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return ast.parse(fh.read(), filename=path)
    except (SyntaxError, ValueError, OSError):
        return None


def _attr_col(node: ast.Attribute) -> int:
    """`obj.name` 里 name 的列号：用节点末尾回推，避免把 obj 也算进去。"""
    end = getattr(node, "end_col_offset", None)
    if end is None:
        return getattr(node, "col_offset", 0)
    return max(0, end - len(node.attr))


def _definition_nodes(tree: ast.AST) -> Iterable[tuple[str, ast.AST]]:
    """模块级/类级/函数级的所有命名定义，含 class/def/赋值目标/import 别名。"""
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            yield node.name, node
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                for name in _target_names(target):
                    yield name, target
        elif isinstance(node, ast.AnnAssign):
            for name in _target_names(node.target):
                yield name, node.target
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                yield (alias.asname or alias.name).split(".")[0], alias


def _target_names(node: ast.AST) -> Iterable[str]:
    if isinstance(node, ast.Name):
        yield node.id
    elif isinstance(node, (ast.Tuple, ast.List)):
        for elt in node.elts:
            yield from _target_names(elt)


def find_definitions(name: str, root: str, limit: int = 50) -> list[Occurrence]:
    out: list[Occurrence] = []
    for path in iter_python_files(root):
        tree = _parse(path)
        if tree is None:
            continue
        for sym, node in _definition_nodes(tree):
            if sym != name:
                continue
            out.append(Occurrence(file=os.path.relpath(path, root),
                                  line=getattr(node, "lineno", 1),
                                  col=getattr(node, "col_offset", 0),
                                  text=sym, kind="definition"))
            if len(out) >= limit:
                return out
    return out


def find_references(name: str, root: str, limit: int = 500) -> list[Occurrence]:
    """AST 引用：`Name` 与 `Attribute` 节点，注释/字符串不参与。"""
    out: list[Occurrence] = []
    for path in iter_python_files(root):
        tree = _parse(path)
        if tree is None:
            continue
        for node in ast.walk(tree):
            hit: Optional[Occurrence] = None
            if isinstance(node, ast.Name) and node.id == name:
                hit = Occurrence(file=os.path.relpath(path, root),
                                 line=node.lineno, col=node.col_offset,
                                 text=name, kind="reference")
            elif isinstance(node, ast.Attribute) and node.attr == name:
                hit = Occurrence(file=os.path.relpath(path, root),
                                 line=node.lineno, col=_attr_col(node),
                                 text=name, kind="reference")
            if hit is not None:
                out.append(hit)
                if len(out) >= limit:
                    return out
    return out


def _lsp_module():
    """lsp.py 是可选的：没装 pyright 时它也能导入，只是 available() 为 False。"""
    try:
        from . import lsp  # type: ignore
        return lsp
    except Exception:
        return None


def _via_lsp(name: str, root: str, limit: int) -> Optional[QueryResult]:
    lsp = _lsp_module()
    if lsp is None or lsp.find_server_command() is None:
        return None
    defs = find_definitions(name, root, limit=5)
    if not defs:
        return None
    target = defs[0]
    session = lsp.get_session(root)
    session.maybe_expire()
    try:
        refs = session.references(
            os.path.join(root, target.file), target.line, target.col,
            include_declaration=False,
        )
    except Exception:
        session.close()
        return None
    occurrences = [
        Occurrence(file=os.path.relpath(loc.file, root), line=loc.line, col=loc.col,
                   text=name, kind="reference")
        for loc in refs
    ]
    # pyright 的 character 是 UTF-16 计数的；这里只用于定位行，不参与匹配
    return QueryResult(name=name, backend="lsp", definitions=defs[:limit],
                       references=occurrences[:limit],
                       note=f"LSP 命中 {len(refs)} 处（定义取自 AST 索引）")


def query(name: str, root: str = ".", with_refs: bool = True,
          limit: int = 200, prefer_lsp: bool = True) -> QueryResult:
    root = os.path.abspath(root)
    definitions = find_definitions(name, root, limit=limit)
    if not with_refs:
        return QueryResult(name=name, backend="ast", definitions=definitions)

    if prefer_lsp:
        from_lsp = _via_lsp(name, root, limit)
        if from_lsp is not None:
            return from_lsp

    references = find_references(name, root, limit=limit)
    return QueryResult(name=name, backend="ast", definitions=definitions,
                       references=references,
                       note="无可用语言服务器，AST 兜底（同名变量会被算进来）")


def _render(result: QueryResult, root: str) -> str:
    lines = [f"{result.name}  [{result.backend}]"]
    if not result.definitions:
        lines.append("  未找到定义")
    for d in result.definitions:
        lines.append(f"  定义  {d.file}:{d.line}")
    for r in result.references:
        lines.append(f"  引用  {r.file}:{r.line}")
    if result.note:
        lines.append(f"  ({result.note})")
    return "\n".join(lines)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="symbols", description="符号级定义/引用查询")
    parser.add_argument("name")
    parser.add_argument("--root", default=".")
    parser.add_argument("--refs", action="store_true", help="同时查引用")
    parser.add_argument("--limit", type=int, default=200)
    parser.add_argument("--no-lsp", action="store_true", help="强制 AST 后端")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    result = query(args.name, args.root, with_refs=args.refs, limit=args.limit,
                   prefer_lsp=not args.no_lsp)
    if args.json:
        print(json.dumps(result.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(_render(result, args.root))
    return 0


if __name__ == "__main__":
    sys.exit(main())
