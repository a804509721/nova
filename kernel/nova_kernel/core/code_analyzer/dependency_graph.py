"""Dependency graph for code analysis."""
from collections import defaultdict
from typing import Optional


class DependencyGraph:
    """Directed dependency graph between files/modules."""

    def __init__(self):
        self._deps: dict[str, set[str]] = defaultdict(set)
        self._reverse: dict[str, set[str]] = defaultdict(set)

    def add_dependency(self, source: str, target: str):
        """Add a dependency: source depends on target."""
        self._deps[source].add(target)
        self._reverse[target].add(source)

    def get_dependencies(self, source: str) -> set[str]:
        """Get all dependencies of a source."""
        return self._deps.get(source, set())

    def get_dependents(self, target: str) -> set[str]:
        """Get all files that depend on a target."""
        return self._reverse.get(target, set())

    def get_transitive_dependents(self, target: str, max_depth: int = 8) -> list[str]:
        """Get every file that depends on target, directly or through a chain.

        只返回直接依赖者会让「改底层文件」看起来只波及一个文件，风险被系统性
        低估：改 `memory/__init__.py` 时，直接 import 它的只有一层，真正会断的
        是三层之外的入口。这里在反向图上做 BFS，max_depth 兼作环与巨型图的刹车。
        """
        seen: set[str] = set()
        ordered: list[str] = []
        frontier = [target]
        for _ in range(max_depth):
            nxt: list[str] = []
            # 同层按名字排序：反向图里存的是 set，不排序的话每次运行顺序都不一样，
            # 报告 diff 会凭空抖动（测试也会 3 次红 2 次绿）。
            for node in frontier:
                for dependent in sorted(self._reverse.get(node, ())):
                    if dependent != target and dependent not in seen:
                        seen.add(dependent)
                        ordered.append(dependent)
                        nxt.append(dependent)
            if not nxt:
                break
            frontier = nxt
        return ordered

    def get_all_files(self) -> set[str]:
        """Get all files in the graph."""
        return set(self._deps.keys()) | set(self._reverse.keys())

    def get_circular_dependencies(self) -> list[tuple[str, str]]:
        """Find circular dependencies."""
        circular = []
        for source in self._deps:
            for target in self._deps[source]:
                if source in self._deps.get(target, set()):
                    circular.append((source, target))
        return circular

    def get_leaf_nodes(self) -> set[str]:
        """Get files with no dependencies (leaf nodes)."""
        all_files = self.get_all_files()
        return {f for f in all_files if not self._deps.get(f)}

    def get_root_nodes(self) -> set[str]:
        """Get files that nothing depends on (root nodes)."""
        all_files = self.get_all_files()
        return {f for f in all_files if not self._reverse.get(f)}

    def to_mermaid(self) -> str:
        """Export graph as Mermaid diagram."""
        lines = ["graph TD"]
        file_map = {}
        for i, f in enumerate(sorted(self.get_all_files())):
            file_map[f] = f"n{i}"
            name = f.split("/")[-1]
            lines.append(f"    n{i}[{name}]")
        for source, targets in self._deps.items():
            for target in targets:
                if source in file_map and target in file_map:
                    lines.append(f"    {file_map[source]} --> {file_map[target]}")
        return "\n".join(lines)

    def get_stats(self) -> dict:
        """Get graph statistics."""
        all_files = self.get_all_files()
        return {
            "total_files": len(all_files),
            "total_edges": sum(len(v) for v in self._deps.values()),
            "circular": len(self.get_circular_dependencies()),
            "leaf_nodes": len(self.get_leaf_nodes()),
            "root_nodes": len(self.get_root_nodes()),
            "most_depended": sorted(
                [(f, len(self._reverse[f])) for f in all_files],
                key=lambda x: -x[1]
            )[:10],
            "most_dependent": sorted(
                [(f, len(self._deps[f])) for f in all_files],
                key=lambda x: -x[1]
            )[:10],
        }
