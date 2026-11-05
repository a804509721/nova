"""Base language extractor interface."""
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from enum import Enum
from typing import Optional


class SymbolKind(Enum):
    FUNCTION = "function"
    CLASS = "class"
    METHOD = "method"
    VARIABLE = "variable"
    CONSTANT = "constant"
    INTERFACE = "interface"
    ENUM = "enum"
    STRUCT = "struct"
    MODULE = "module"
    IMPORT = "import"
    DECORATOR = "decorator"
    TYPE_ALIAS = "type_alias"
    PROPERTY = "property"
    PARAMETER = "parameter"
    NAMESPACE = "namespace"


@dataclass
class Symbol:
    name: str
    kind: SymbolKind
    line: int
    end_line: Optional[int] = None
    col: int = 0
    parent: Optional[str] = None  # parent scope name
    file_path: str = ""
    signature: str = ""
    docstring: str = ""
    language: str = ""
    metadata: dict = field(default_factory=dict)

    @property
    def qualified_name(self) -> str:
        if self.parent:
            return f"{self.parent}.{self.name}"
        return self.name

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "kind": self.kind.value,
            "line": self.line,
            "end_line": self.end_line,
            "col": self.col,
            "parent": self.parent,
            "file_path": self.file_path,
            "signature": self.signature,
            "docstring": self.docstring,
            "language": self.language,
            "qualified_name": self.qualified_name,
        }


class LanguageExtractor(ABC):
    """Base class for language-specific symbol extractors."""

    @property
    @abstractmethod
    def language(self) -> str:
        """Language identifier."""
        ...

    @property
    @abstractmethod
    def file_extensions(self) -> list[str]:
        """File extensions this extractor handles."""
        ...

    @abstractmethod
    def extract_symbols(self, source: str, file_path: str = "") -> list[Symbol]:
        """Extract all symbols from source code."""
        ...

    def extract_imports(self, source: str) -> list[str]:
        """Extract import statements."""
        return []

    def extract_dependencies(self, source: str) -> list[str]:
        """Extract external dependencies."""
        return []

    def supports(self, file_path: str) -> bool:
        """Check if this extractor supports the given file."""
        return any(file_path.endswith(ext) for ext in self.file_extensions)
