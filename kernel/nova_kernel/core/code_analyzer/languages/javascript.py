"""JavaScript/TypeScript symbol extractor using regex."""
import re
from .base import LanguageExtractor, Symbol, SymbolKind


class JavaScriptExtractor(LanguageExtractor):
    @property
    def language(self) -> str:
        return "javascript"

    @property
    def file_extensions(self) -> list[str]:
        return [".js", ".jsx", ".mjs", ".cjs"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        lines = source.split("\n")
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            # Function declarations
            m = re.match(r"(?:export\s+)?(?:async\s+)?function\s+(\w+)", stripped)
            if m:
                sig = self._extract_to_closing_paren(line, m.start())
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.FUNCTION, line=i, col=m.start(), file_path=file_path, signature=sig, language="javascript"))
                continue
            # Arrow functions / const assignments
            m = re.match(r"(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.VARIABLE, line=i, col=m.start(), file_path=file_path, language="javascript"))
                continue
            # Class
            m = re.match(r"(?:export\s+)?class\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.CLASS, line=i, col=m.start(), file_path=file_path, language="javascript"))
                continue
            # Method definition
            m = re.match(r"(?:async\s+)?(\w+)\s*\(", stripped)
            if m and m.group(1) not in ("if", "for", "while", "switch", "catch", "return"):
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.METHOD, line=i, col=m.start(), file_path=file_path, language="javascript"))
                continue
            # Exports
            m = re.match(r"export\s+(?:default\s+)?(?:const|let|var|function|class)\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.VARIABLE, line=i, file_path=file_path, language="javascript"))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        imports = []
        for m in re.finditer(r"""(?:import|require\s*\()\s*['"]([^'"\s]+)['"]""", source):
            imports.append(m.group(1))
        return imports

    def _extract_to_closing_paren(self, line: str, start: int) -> str:
        depth = 0
        for i in range(start, len(line)):
            if line[i] == "(":
                depth += 1
            elif line[i] == ")":
                depth -= 1
                if depth == 0:
                    return line[start:i+1]
        return line[start:]


class TypeScriptExtractor(JavaScriptExtractor):
    @property
    def language(self) -> str:
        return "typescript"

    @property
    def file_extensions(self) -> list[str]:
        return [".ts", ".tsx", ".mts", ".cts"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = super().extract_symbols(source, file_path)
        lines = source.split("\n")
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            # Interface
            m = re.match(r"(?:export\s+)?interface\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.INTERFACE, line=i, file_path=file_path, language="typescript"))
            # Type alias
            m = re.match(r"(?:export\s+)?type\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.TYPE_ALIAS, line=i, file_path=file_path, language="typescript"))
            # Enum
            m = re.match(r"(?:export\s+)?(?:const\s+)?enum\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.ENUM, line=i, file_path=file_path, language="typescript"))
        return symbols
