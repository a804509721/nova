"""S5 验收：符号级查询和 grep 在同一问题上结果的差异。

三个用例都取自本仓库真实代码，断言的是"AST 比 grep 少报了什么"，而不是
"AST 报得更多"。不依赖语言服务器 —— 无 pyright 时这里必须仍然全绿。
"""

import os
import shutil
import subprocess
import sys
import unittest

KERNEL = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if KERNEL not in sys.path:
    sys.path.insert(0, KERNEL)

from nova_kernel.core.code_agent.symbols import (  # noqa: E402
    find_definitions,
    find_references,
    find_server_command,
    iter_python_files,
    query,
)


def _line_of(root: str, rel_path: str, line: int) -> str:
    with open(os.path.join(root, rel_path), "r", encoding="utf-8", errors="replace") as fh:
        for i, text in enumerate(fh, 1):
            if i == line:
                return text.rstrip("\n")
    return ""


def _grep_lines(name: str) -> list[tuple[str, int]]:
    out = subprocess.run(
        ["grep", "-rn", name, "--include=*.py", "."],
        cwd=KERNEL, capture_output=True, text=True,
    ).stdout.splitlines()
    rows = []
    for raw in out:
        parts = raw.split(":", 2)
        if len(parts) < 2:
            continue
        # grep 的 cwd 固定是 KERNEL，它给的是相对 KERNEL 的路径。
        # 直接拿去 relpath 会按「当前工作目录」再解析一次：从仓库根跑 CI 时
        # 路径带 .. 前缀，AST 子集断言必红（测试自身 bug，不是查询后端的问题）。
        raw_path = parts[0]
        full = raw_path if os.path.isabs(raw_path) else os.path.join(KERNEL, raw_path)
        path = os.path.relpath(full, KERNEL)
        rows.append((path, int(parts[1])))
    return rows


class SymbolQueryTest(unittest.TestCase):
    def test_never_scans_vendor_dirs(self):
        """用例 1：grep 会扫进 .venv，符号查询不扫。"""
        files = list(iter_python_files(KERNEL))
        self.assertTrue(files)
        for path in files:
            rel = os.path.relpath(path, KERNEL)
            self.assertNotIn(".venv", rel)
            self.assertNotIn("node_modules", rel)

    def test_hits_are_code_not_comments(self):
        """用例 2：每一处命中都是真实语法节点，注释行不进结果。"""
        for name in ("auto_extract", "promote_short_term", "end_turn"):
            for occ in find_definitions(name, KERNEL) + find_references(name, KERNEL):
                text = _line_of(KERNEL, occ.file, occ.line)
                self.assertTrue(text, f"{occ.file}:{occ.line} 行不存在")
                self.assertIn(name, text)
                self.assertFalse(text.lstrip().startswith("#"),
                                 f"{occ.file}:{occ.line} 是注释却被算作 {name} 的引用")

    @unittest.skipUnless(shutil.which("grep"), "需要 grep 做对照")
    def test_grep_overreports_by_comments(self):
        """用例 3：同一符号，grep 命中里有一部分是注释/文档字符串。"""
        name = "auto_extract"
        ast_hits = {(d.file, d.line) for d in find_definitions(name, KERNEL)}
        ast_hits |= {(r.file, r.line) for r in find_references(name, KERNEL)}
        grep_hits = set(_grep_lines(name))

        self.assertTrue(ast_hits)
        self.assertLessEqual(ast_hits, grep_hits, "AST 命中必须是 grep 命中的子集")

        extra = sorted(grep_hits - ast_hits)
        self.assertTrue(extra, "这个符号本应有 grep 独有的命中")
        comment_like = 0
        for rel, line in extra:
            text = _line_of(KERNEL, rel, line).lstrip()
            if text.startswith("#") or text.startswith('"') or text.startswith("'"):
                comment_like += 1
        self.assertGreaterEqual(comment_like, 1,
                                f"grep 独有命中共 {len(extra)} 处，其中没有一行是注释/字符串")


class LspBackendTest(unittest.TestCase):
    """有 pyright 才跑；没有时必须静默跳过，不能让测试集变红。"""

    def setUp(self):
        cmd = find_server_command()
        if not cmd:
            self.skipTest("没有 pyright-langserver")

    def test_falls_back_to_ast_without_server(self):
        """显式关掉 LSP，后端标识必须诚实写成 ast。"""
        result = query("_render", KERNEL, prefer_lsp=False)
        self.assertEqual(result.backend, "ast")
        self.assertTrue(result.note)

    def test_lsp_is_never_worse_than_ast(self):
        """同名不同绑定（close 在 6 个类里各有一份）是 AST 的典型假阳性。

        LSP 按位置解析，返回数不该超过 AST；若超过说明它把别的绑定的引用混进来了。
        """
        ast_result = query("close", KERNEL, prefer_lsp=False)
        lsp_result = query("close", KERNEL, prefer_lsp=True)
        self.assertEqual(lsp_result.backend, "lsp")
        self.assertLessEqual(len(lsp_result.references), len(ast_result.references))

    def test_lsp_matches_ast_on_unambiguous_symbol(self):
        """唯一绑定的符号，两个后端必须给同一批位置 —— 差异只能来自精度，不能来自漏报。"""
        ast_result = query("auto_extract", KERNEL, prefer_lsp=False)
        lsp_result = query("auto_extract", KERNEL, prefer_lsp=True)
        self.assertEqual(lsp_result.backend, "lsp")
        ast_set = {(r.file, r.line) for r in ast_result.references}
        lsp_set = {(r.file, r.line) for r in lsp_result.references}
        self.assertEqual(ast_set, lsp_set)


if __name__ == "__main__":
    unittest.main(verbosity=2)
