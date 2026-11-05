"""Context manager for code editing - provides contextual information for edits."""
import os
import re
from dataclasses import dataclass, field
from typing import Optional
from .analyzer import CodeAnalyzer
from .dependency_graph import DependencyGraph


@dataclass
class EditContext:
    """Provides contextual information for a specific code location."""
    file_path: str
    line_start: int
    line_end: int
    current_scope: Optional[dict] = None  # {name, kind, start_line, end_line}
    used_symbols: list[dict] = field(default_factory=list)  # [{name, kind, file_path, line}]
    imported_symbols: list[dict] = field(default_factory=list)
    relevant_files: list[str] = field(default_factory=list)
    context_summary: str = ""


class ContextManager:
    """Manages the symbol table and dependency graph to provide code context."""

    def __init__(self, project_root: str):
        self.project_root = os.path.abspath(project_root)
        self.analyzer = CodeAnalyzer()
        self.dependency_graph = DependencyGraph()
        self._symbol_cache: dict[str, list] = {}  # file_path -> symbols
        self._file_cache: dict[str, str] = {}  # file_path -> content

    def get_edit_context(self, file_path: str, line_start: int, line_end: int) -> EditContext:
        """Gets contextual information for a given edit location.

        Returns:
            EditContext with information about the current scope, used symbols,
            imported symbols, and relevant files.
        """
        # Normalize path
        if not os.path.isabs(file_path):
            file_path = os.path.join(self.project_root, file_path)

        # Get file content
        content = self._get_file_content(file_path)
        if not content:
            return EditContext(file_path=file_path, line_start=line_start, line_end=line_end)

        # Find current scope (function or class)
        current_scope = self._find_current_scope(file_path, line_start)

        # Find symbols used in the edit region
        used_symbols = self._find_used_symbols(file_path, content, line_start, line_end)

        # Find imported symbols
        imported_symbols = self._find_imported_symbols(file_path, content)

        # Find relevant files (dependencies and dependents)
        relevant_files = self._find_relevant_files(file_path)

        # Build context summary
        context_summary = self._build_context_summary(
            current_scope, used_symbols, imported_symbols, relevant_files
        )

        return EditContext(
            file_path=file_path,
            line_start=line_start,
            line_end=line_end,
            current_scope=current_scope,
            used_symbols=used_symbols,
            imported_symbols=imported_symbols,
            relevant_files=relevant_files,
            context_summary=context_summary,
        )

    def _get_file_content(self, file_path: str) -> str:
        """Get file content with caching."""
        if file_path not in self._file_cache:
            try:
                with open(file_path, 'r', encoding='utf-8', errors='replace') as f:
                    self._file_cache[file_path] = f.read()
            except (IOError, OSError):
                return ""
        return self._file_cache[file_path]

    def _get_file_symbols(self, file_path: str) -> list:
        """Get symbols for a file with caching."""
        if file_path not in self._symbol_cache:
            symbols = self.analyzer.analyze_file(file_path)
            self._symbol_cache[file_path] = [s.__dict__ for s in symbols]
        return self._symbol_cache[file_path]

    def _find_current_scope(self, file_path: str, line: int) -> Optional[dict]:
        """Find the function or class that contains the given line."""
        symbols = self._get_file_symbols(file_path)
        best_match = None
        best_size = float('inf')

        for sym in symbols:
            start = sym.get('start_line', 0)
            end = sym.get('end_line', 0)
            if start <= line <= end:
                size = end - start
                if size < best_size:
                    best_size = size
                    best_match = sym

        return best_match

    def _find_used_symbols(self, file_path: str, content: str, line_start: int, line_end: int) -> list[dict]:
        """Find symbols referenced in the edit region."""
        lines = content.split('\n')
        edit_region = '\n'.join(lines[max(0, line_start-1):line_end])

        # Get all symbols from the project
        all_symbols = self._get_project_symbols()

        used = []
        for sym in all_symbols:
            name = sym.get('name', '')
            if name and len(name) > 2 and name in edit_region:
                # Check it's not just a substring of a longer word
                pattern = r'\b' + re.escape(name) + r'\b'
                if re.search(pattern, edit_region):
                    used.append(sym)

        return used[:20]  # Limit to top 20

    def _find_imported_symbols(self, file_path: str, content: str) -> list[dict]:
        """Find symbols that are imported in the file."""
        imported = []
        lines = content.split('\n')

        for i, line in enumerate(lines[:50], 1):  # Check first 50 lines
            line = line.strip()
            # Python imports
            if line.startswith('import ') or line.startswith('from '):
                imported.append({'name': line, 'kind': 'import', 'file_path': file_path, 'line': i})
            # JavaScript/TypeScript imports
            elif line.startswith('import ') and ('from ' in line or '{' in line):
                imported.append({'name': line, 'kind': 'import', 'file_path': file_path, 'line': i})
            # Go imports
            elif line.startswith('"') and line.endswith('"'):
                imported.append({'name': line, 'kind': 'import', 'file_path': file_path, 'line': i})

        return imported

    def _find_relevant_files(self, file_path: str) -> list[str]:
        """Find files that are related to the given file."""
        relevant = set()

        # Get dependencies
        deps = self.dependency_graph.get_dependencies(file_path)
        relevant.update(deps)

        # Get dependents
        dependents = self.dependency_graph.get_dependents(file_path)
        relevant.update(dependents)

        # Get files with same name (test files, etc.)
        basename = os.path.basename(file_path)
        name_without_ext = os.path.splitext(basename)[0]

        for root, dirs, files in os.walk(self.project_root):
            dirs[:] = [d for d in dirs if d not in ['__pycache__', 'node_modules', '.git', '.venv']]
            for f in files:
                if name_without_ext in f and f != basename:
                    relevant.add(os.path.join(root, f))

        return list(relevant)[:10]  # Limit to 10 files

    def _get_project_symbols(self) -> list[dict]:
        """Get all symbols from the project."""
        all_symbols = []
        for root, dirs, files in os.walk(self.project_root):
            dirs[:] = [d for d in dirs if d not in ['__pycache__', 'node_modules', '.git', '.venv']]
            for f in files:
                fpath = os.path.join(root, f)
                symbols = self._get_file_symbols(fpath)
                all_symbols.extend(symbols)
        return all_symbols

    def _build_context_summary(self, scope, used_symbols, imported_symbols, relevant_files) -> str:
        """Build a human-readable context summary."""
        parts = []

        if scope:
            parts.append(f"Current scope: {scope.get('kind', 'unknown')} '{scope.get('name', 'unknown')}' (lines {scope.get('start_line', '?')}-{scope.get('end_line', '?')})")

        if used_symbols:
            names = [s.get('name', '?') for s in used_symbols[:5]]
            parts.append(f"Used symbols: {', '.join(names)}")

        if imported_symbols:
            parts.append(f"Imports: {len(imported_symbols)} import statements")

        if relevant_files:
            parts.append(f"Related files: {len(relevant_files)} files")

        return ' | '.join(parts) if parts else "No context available"

    def find_symbol_definition(self, name: str) -> Optional[dict]:
        """Find where a symbol is defined."""
        all_symbols = self._get_project_symbols()
        for sym in all_symbols:
            if sym.get('name') == name:
                return sym
        return None

    def find_symbol_references(self, name: str) -> list[dict]:
        """Find all references to a symbol."""
        refs = []
        all_symbols = self._get_project_symbols()

        for sym in all_symbols:
            file_path = sym.get('file_path', '')
            content = self._get_file_content(file_path)
            if not content:
                continue

            # Search for the symbol in the file
            pattern = r'\b' + re.escape(name) + r'\b'
            for i, line in enumerate(content.split('\n'), 1):
                if re.search(pattern, line):
                    refs.append({
                        'file_path': file_path,
                        'line': i,
                        'content': line.strip()
                    })

        return refs

    def get_file_dependencies(self, file_path: str) -> dict:
        """Get dependencies and dependents for a file."""
        return {
            'dependencies': list(self.dependency_graph.get_dependencies(file_path)),
            'dependents': list(self.dependency_graph.get_dependents(file_path)),
        }
