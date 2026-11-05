"""Simple regex-based extractors for additional languages."""
import re
from .base import LanguageExtractor, Symbol, SymbolKind


class RubyExtractor(LanguageExtractor):
    @property
    def language(self) -> str: return "ruby"
    @property
    def file_extensions(self) -> list[str]: return [".rb", ".erb", ".rake"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        for i, line in enumerate(source.split("\n"), 1):
            stripped = line.strip()
            m = re.match(r"(?:def|class|module)\s+(\w[!?]?)", stripped)
            if m:
                kind = SymbolKind.FUNCTION if stripped.startswith("def") else SymbolKind.CLASS
                symbols.append(Symbol(name=m.group(1), kind=kind, line=i, file_path=file_path, language="ruby"))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        return [m.group(1) for m in re.finditer(r"require\s+['\"](\S+)['\"]", source)]


class PhpExtractor(LanguageExtractor):
    @property
    def language(self) -> str: return "php"
    @property
    def file_extensions(self) -> list[str]: return [".php", ".phtml"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        for i, line in enumerate(source.split("\n"), 1):
            stripped = line.strip()
            m = re.match(r"(?:abstract\s+)?(?:class|interface|trait)\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.CLASS, line=i, file_path=file_path, language="php"))
            m = re.match(r"(?:public|protected|private)?\s*(?:static\s+)?function\s+(\w+)", stripped)
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.METHOD, line=i, file_path=file_path, language="php"))
        return symbols

    def extract_imports(self, source: str) -> list[str]:
        return [m.group(1) for m in re.finditer(r"use\s+([\w\\]+)", source)]


class ShellExtractor(LanguageExtractor):
    @property
    def language(self) -> str: return "shell"
    @property
    def file_extensions(self) -> list[str]: return [".sh", ".bash", ".zsh", ".fish"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        for i, line in enumerate(source.split("\n"), 1):
            m = re.match(r"^(\w[\w_]*)\s*\(\)\s*\{?", line.strip())
            if m:
                symbols.append(Symbol(name=m.group(1), kind=SymbolKind.FUNCTION, line=i, file_path=file_path, language="shell"))
        return symbols


class SqlExtractor(LanguageExtractor):
    @property
    def language(self) -> str: return "sql"
    @property
    def file_extensions(self) -> list[str]: return [".sql"]

    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        symbols = []
        pattern = r"(?:CREATE|ALTER)\s+(?:TABLE|VIEW|FUNCTION|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?[`\"']?(\w+)[`\"']?"
        for m in re.finditer(pattern, source, re.IGNORECASE):
            line_num = source[:m.start()].count("\n") + 1
            symbols.append(Symbol(name=m.group(1), kind=SymbolKind.FUNCTION, line=line_num, file_path=file_path, language="sql"))
        return symbols
