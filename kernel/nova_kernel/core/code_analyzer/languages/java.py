"""Java symbol extractor using regex."""
import re
from .base import LanguageExtractor, Symbol, SymbolKind


class JavaExtractor(LanguageExtractor):
    @property
    def language(self) -> str:
        return "java"

    @property
    def file_extensions(self) -> list[str]:
        return [".java"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        lines = source.split("\n")
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            # Class/interface/enum
            m = re.match(r"(?:public\s+)?(?:abstract\s+)?(?:final\s+)?(class|interface|enum)\s+(\w+)", stripped)
            if m:
                kind = SymbolKind.CLASS if m.group(1) == "class" else (SymbolKind.INTERFACE if m.group(1) == "interface" else SymbolKind.ENUM)
                symbols.append(Symbol(name=m.group(2), kind=kind, line=i, file_path=file_path, language="java"))
                continue
            # Method
            m = re.match(r"(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:synchronized\s+)?(?:abstract\s+)?[\w<>\[\]\s]+\s+(\w+)\s*\(", stripped)
            if m and m.group(1) not in ("if", "for", "while", "switch", "catch", "return", "new"):
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.METHOD, line=i, file_path=file_path, language="java"))
                continue
            # Field
            m = re.match(r"(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?[\w<>\[\]]+\s+(\w+)\s*[;=]", stripped)
            if m and m.group(1) not in ("return", "new", "throw"):
                kind = SymbolKind.CONSTANT if "final" in stripped else SymbolKind.VARIABLE
                symbols.append(Symbol(name=m.group(1), kind=kind, line=i, file_path=file_path, language="java"))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        imports = []
        for m in re.finditer(r"import\s+(?:static\s+)?([\w.]+);", source):
            imports.append(m.group(1))
        return imports
