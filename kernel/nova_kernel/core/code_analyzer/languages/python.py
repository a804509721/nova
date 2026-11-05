"""Python symbol extractor using AST."""
import ast
import re
from typing import Optional
from .base import LanguageExtractor, Symbol, SymbolKind


class PythonExtractor(LanguageExtractor):
    @property
    def language(self) -> str:
        return "python"

    @property
    def file_extensions(self) -> list[str]:
        return [".py", ".pyw", ".pyi"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        try:
            tree = ast.parse(source)
        except SyntaxError:
            return self._extract_regex(source, file_path)

        for node in ast.iter_child_nodes(tree):
            symbols.extend(self._visit_node(node, file_path, parent=None))
        return symbols

    def _visit_node(self, node, file_path: str, parent: Optional[str]) -> list[Symbol]:
        symbols = []
        if isinstance(node, ast.FunctionDef) or isinstance(node, ast.AsyncFunctionDef):
            sig = self._get_signature(node)
            doc = ast.get_docstring(node) or ""
            symbols.append(Symbol(
                name=node.name, kind=SymbolKind.METHOD if parent else SymbolKind.FUNCTION,
                line=node.lineno, end_line=getattr(node, "end_lineno", None),
                col=node.col_offset, parent=parent, file_path=file_path,
                signature=sig, docstring=doc, language="python"
            ))
            for child in ast.iter_child_nodes(node):
                symbols.extend(self._visit_node(child, file_path, parent=node.name))

        elif isinstance(node, ast.ClassDef):
            doc = ast.get_docstring(node) or ""
            bases = [self._get_name(b) for b in node.bases]
            symbols.append(Symbol(
                name=node.name, kind=SymbolKind.CLASS, line=node.lineno,
                end_line=getattr(node, "end_lineno", None), col=node.col_offset,
                parent=parent, file_path=file_path, docstring=doc, language="python",
                metadata={"bases": bases}
            ))
            for child in ast.iter_child_nodes(node):
                symbols.extend(self._visit_node(child, file_path, parent=node.name))

        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    symbols.append(Symbol(
                        name=target.id, kind=SymbolKind.VARIABLE,
                        line=node.lineno, col=node.col_offset,
                        parent=parent, file_path=file_path, language="python"
                    ))

        elif isinstance(node, ast.Import):
            for alias in node.names:
                symbols.append(Symbol(
                    name=alias.name, kind=SymbolKind.IMPORT,
                    line=node.lineno, col=node.col_offset,
                    file_path=file_path, language="python",
                    metadata={"asname": alias.asname}
                ))

        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            for alias in node.names:
                symbols.append(Symbol(
                    name=f"{module}.{alias.name}" if module else alias.name,
                    kind=SymbolKind.IMPORT, line=node.lineno, col=node.col_offset,
                    file_path=file_path, language="python",
                    metadata={"module": module, "asname": alias.asname}
                ))

        return symbols

    def _get_signature(self, node) -> str:
        args = []
        for a in node.args.args:
            arg = a.arg
            if a.annotation:
                arg += f": {ast.unparse(a.annotation)}"
            args.append(arg)
        ret = ""
        if node.returns:
            ret = f" -> {ast.unparse(node.returns)}"
        prefix = "async " if isinstance(node, ast.AsyncFunctionDef) else ""
        return f"{prefix}def {node.name}({', '.join(args)}){ret}"

    def _get_name(self, node) -> str:
        if isinstance(node, ast.Name):
            return node.id
        elif isinstance(node, ast.Attribute):
            return f"{self._get_name(node.value)}.{node.attr}"
        return ast.unparse(node)

    def _extract_regex(self, source: str, file_path: str) -> list[Symbol]:
        """Fallback regex extraction for syntax-error files."""
        symbols = []
        for i, line in enumerate(source.split("\n"), 1):
            m = re.match(r"^(?:async\s+)?def\s+(\w+)", line)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.FUNCTION, line=i, file_path=file_path, language="python"))
            m = re.match(r"^class\s+(\w+)", line)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.CLASS, line=i, file_path=file_path, language="python"))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        imports = []
        try:
            tree = ast.parse(source)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    imports.extend(a.name for a in node.names)
                elif isinstance(node, ast.ImportFrom) and node.module:
                    imports.append(node.module)
        except SyntaxError:
            for line in source.split("\n"):
                m = re.match(r"^(?:from\s+(\S+)\s+)?import\s+", line)
                if m and m.group(1):
                    imports.append(m.group(1))
        return imports
