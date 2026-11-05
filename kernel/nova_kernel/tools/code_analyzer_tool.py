"""Code analyzer tool - provides code analysis capabilities to the agent."""
import json
import os
from ..core.code_analyzer import CodeAnalyzer, SymbolKind

_analyzer = None

def get_analyzer():
    global _analyzer
    if _analyzer is None:
        _analyzer = CodeAnalyzer()
    return _analyzer


def analyze_file(file_path: str) -> str:
    analyzer = get_analyzer()
    if not os.path.exists(file_path):
        return f"Error: File not found: {file_path}"
    summary = analyzer.get_file_summary(file_path)
    return json.dumps(summary, indent=2, ensure_ascii=False)


def analyze_directory(dir_path: str, exclude: str = "") -> str:
    analyzer = get_analyzer()
    if not os.path.isdir(dir_path):
        return f"Error: Directory not found: {dir_path}"
    exclude_patterns = [p.strip() for p in exclude.split(",") if p.strip()] if exclude else None
    all_symbols = analyzer.analyze_directory(dir_path, exclude_patterns)
    
    stats = {
        "total_files": len(all_symbols),
        "total_symbols": sum(len(s) for s in all_symbols.values()),
        "by_language": {},
        "by_kind": {},
        "files": {}
    }
    for fpath, symbols in all_symbols.items():
        rel = os.path.relpath(fpath, dir_path)
        lang = symbols[0].language if symbols else "unknown"
        stats["by_language"][lang] = stats["by_language"].get(lang, 0) + 1
        for s in symbols:
            stats["by_kind"][s.kind.value] = stats["by_kind"].get(s.kind.value, 0) + 1
        stats["files"][rel] = {
            "symbols": len(symbols),
            "functions": [s.name for s in symbols if s.kind in (SymbolKind.FUNCTION, SymbolKind.METHOD)],
            "classes": [s.name for s in symbols if s.kind == SymbolKind.CLASS],
        }
    return json.dumps(stats, indent=2, ensure_ascii=False)


def find_symbol(dir_path: str, symbol_name: str) -> str:
    analyzer = get_analyzer()
    symbol = analyzer.find_symbol(dir_path, symbol_name)
    if not symbol:
        return f"Symbol '{symbol_name}' not found"
    return json.dumps(symbol.to_dict(), indent=2, ensure_ascii=False)


def dependency_graph(dir_path: str) -> str:
    analyzer = get_analyzer()
    graph = analyzer.build_dependency_graph(dir_path)
    stats = graph.get_stats()
    stats["circular"] = [(a, b) for a, b in graph.get_circular_dependencies()]
    return json.dumps(stats, indent=2, ensure_ascii=False)


TOOLS = [
    {
        "name": "analyze_file",
        "description": "Analyze a single source file and extract all symbols (functions, classes, variables, imports). Supports Python, JavaScript, TypeScript, Go, Rust, Java, C/C++, Ruby, PHP, Shell, SQL.",
        "parameters": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Path to the source file to analyze"}
            },
            "required": ["file_path"]
        }
    },
    {
        "name": "analyze_directory",
        "description": "Analyze all source files in a directory. Returns symbol statistics, function/class lists per file.",
        "parameters": {
            "type": "object",
            "properties": {
                "dir_path": {"type": "string", "description": "Path to the directory to analyze"},
                "exclude": {"type": "string", "description": "Comma-separated directory names to exclude"}
            },
            "required": ["dir_path"]
        }
    },
    {
        "name": "find_symbol",
        "description": "Find a specific symbol (function, class, etc.) by name in a codebase.",
        "parameters": {
            "type": "object",
            "properties": {
                "dir_path": {"type": "string", "description": "Root directory to search in"},
                "symbol_name": {"type": "string", "description": "Name of the symbol to find"}
            },
            "required": ["dir_path", "symbol_name"]
        }
    },
    {
        "name": "dependency_graph",
        "description": "Build and analyze the dependency graph for a codebase. Shows import relationships, circular dependencies, and statistics.",
        "parameters": {
            "type": "object",
            "properties": {
                "dir_path": {"type": "string", "description": "Root directory to analyze"}
            },
            "required": ["dir_path"]
        }
    }
]
