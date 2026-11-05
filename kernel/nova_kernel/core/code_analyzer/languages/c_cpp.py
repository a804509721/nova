"""C/C++ symbol extractor using regex."""
import re
from .base import LanguageExtractor, Symbol, SymbolKind


class CCppExtractor(LanguageExtractor):
    def __init__(self, language: str = "c"):
        self._lang = language

    @property
    def language(self) -> str:
        return self._lang

    @property
    def file_extensions(self) -> list[str]:
        if self._lang == "c":
            return [".c", ".h"]
        return [".cpp", ".cxx", ".cc", ".hpp", ".hxx", ".hh"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        lines = source.split("\n")
        for i, line in enumerate(lines, 1):
            stripped = line.strip()
            # Function definition (has body after paren)
            m = re.match(r"(?:static\s+)?(?:inline\s+)?(?:const\s+)?[\w*]+\s+(\w+)\s*\([^)]*\)\s*\{?", stripped)
            if m and m.group(1) not in ("if", "for", "while", "switch", "return", "sizeof", "typeof"):
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.FUNCTION, line=i, file_path=file_path, language=self._lang))
                continue
            # Struct/class
            m = re.match(r"(?:typedef\s+)?(?:struct|class)\s+(\w+)", stripped)
            if m:
                kind = SymbolKind.STRUCT if "struct" in stripped else SymbolKind.CLASS
                symbols.append(Symbol(name=m.group(1), kind=kind, line=i, file_path=file_path, language=self._lang))
                continue
            # Enum
            m = re.match(r"enum\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.ENUM, line=i, file_path=file_path, language=self._lang))
                continue
            # Typedef
            m = re.match(r"typedef\s+.+\s+(\w+);", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.TYPE_ALIAS, line=i, file_path=file_path, language=self._lang))
                continue
            # #define macro
            m = re.match(r"#define\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.CONSTANT, line=i, file_path=file_path, language=self._lang))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        imports = []
        for m in re.finditer(r'#include\s*[<"]([^>"]+)[>"]', source):
            imports.append(m.group(1))
        return imports


class CExtractor(CCppExtractor):
    def __init__(self):
        super().__init__("c")


class CppExtractor(CCppExtractor):
    def __init__(self):
        super().__init__("cpp")
