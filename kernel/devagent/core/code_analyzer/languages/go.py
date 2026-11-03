"""Go symbol extractor using regex."""
import re
from .base import LanguageExtractor, Symbol, SymbolKind


class GoExtractor(LanguageExtractor):
    @property
    def language(self) -> str:
        return "go"

    @property
    def file_extensions(self) -> list[str]:
        return [".go"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        lines = source.split("\n")
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            # Function
            m = re.match(r"func\s+(?:\((\w+)\s+\*?(\w+)\)\s+)?(\w+)\s*\(", stripped)
            if m:
                receiver = m.group(2) or ""
                name = m.group(3)
                kind = SymbolKind.METHOD if receiver else SymbolKind.FUNCTION
                symbols.append(Symbol(name=name, kind=kind, line=i, parent=receiver, file_path=file_path, language="go"))
                continue
            # Type (struct/interface)
            m = re.match(r"type\s+(\w+)\s+(struct|interface)", stripped)
            if m:
                kind = SymbolKind.STRUCT if m.group(2) == "struct" else SymbolKind.INTERFACE
                symbols.append(Symbol(name=m.group(1), kind=kind, line=i, file_path=file_path, language="go"))
                continue
            # Variable/constant
            m = re.match(r"(?:var|const)\s+(\w+)", stripped)
            if m:
                kind = SymbolKind.CONSTANT if stripped.startswith("const") else SymbolKind.VARIABLE
                symbols.append(Symbol(name=m.group(1), kind=kind, line=i, file_path=file_path, language="go"))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        imports = []
        in_import = False
        for line in source.split("\n"):
            stripped = line.strip()
            if stripped == "import (": in_import = True; continue
            if in_import and stripped == ")": in_import = False; continue
            if in_import:
                m = re.match(r'(?:"([^"]+)"|\w+\s+"([^"]+)")', stripped)
                if m:
                    imports.append(m.group(1) or m.group(2))
            else:
                m = re.match(r'import\s+"([^"]+)"', stripped)
                if m:
                    imports.append(m.group(1))
        return imports
