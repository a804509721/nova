"""Rust symbol extractor using regex."""
import re
from .base import LanguageExtractor, Symbol, SymbolKind


class RustExtractor(LanguageExtractor):
    @property
    def language(self) -> str:
        return "rust"

    @property
    def file_extensions(self) -> list[str]:
        return [".rs"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        lines = source.split("\n")
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            # Function
            m = re.match(r"(?:pub\s+)?(?:async\s+)?fn\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.FUNCTION, line=i, file_path=file_path, language="rust"))
                continue
            # Struct
            m = re.match(r"(?:pub\s+)?struct\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.STRUCT, line=i, file_path=file_path, language="rust"))
                continue
            # Enum
            m = re.match(r"(?:pub\s+)?enum\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.ENUM, line=i, file_path=file_path, language="rust"))
                continue
            # Trait
            m = re.match(r"(?:pub\s+)?trait\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.INTERFACE, line=i, file_path=file_path, language="rust"))
                continue
            # Impl
            m = re.match(r"impl\s+(?:<[^>]+>\s+)?(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.CLASS, line=i, file_path=file_path, language="rust"))
                continue
            # Type alias
            m = re.match(r"(?:pub\s+)?type\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.TYPE_ALIAS, line=i, file_path=file_path, language="rust"))
                continue
            # Constant/static
            m = re.match(r"(?:pub\s+)?(?:const|static)\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.CONSTANT, line=i, file_path=file_path, language="rust"))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        imports = []
        for m in re.finditer(r"use\s+([\w:]+(?:\s*::\s*[\w{}]+)*)", source):
            imports.append(m.group(1).replace(" ", ""))
        return imports
