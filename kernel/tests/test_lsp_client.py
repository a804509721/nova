"""验证 LSP 客户端协议路径真的能跑，而不只是"代码在那里"。

用桩服务器代替 pyright：本机没装语言服务器时，symbols.query 会静默退回 AST，
那条路径永远测不到 LSP。这里直接注入桩会话，钉住三件事：
  1. workspace/symbol 能拿到定义（AST 扫不到 JS/TS 时的唯一入口）
  2. 拿它当锚点能查到引用，backend 标成 lsp
  3. 服务器死了必须退回 AST，且 note 说清后端
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

KERNEL = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if KERNEL not in sys.path:
    sys.path.insert(0, KERNEL)

from nova_kernel.core.code_agent import symbols  # noqa: E402

STUB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "lsp_stub_server.py")


class LspClientTest(unittest.TestCase):
    def test_workspace_symbols_feeds_definitions(self):
        with tempfile.TemporaryDirectory() as root:
            session = symbols._LspSession(root, command=[sys.executable, STUB])
            try:
                locs = session.workspace_symbols("foo")
                self.assertEqual(len(locs), 1)
                self.assertEqual(locs[0].line, 4)  # LSP 0-based -> 1-based
                self.assertEqual(locs[0].col, 2)
            finally:
                session.close()

    def test_query_uses_lsp_when_ast_has_no_definition(self):
        """空工作区：AST 一条定义都找不到，必须靠 LSP 的符号索引。"""
        with tempfile.TemporaryDirectory() as root:
            session = symbols._LspSession(root, command=[sys.executable, STUB])
            try:
                with mock.patch.object(symbols, "find_server_command", return_value=["stub"]), \
                     mock.patch.object(symbols, "get_lsp_session", return_value=session):
                    result = symbols.query("foo", root=root, with_refs=True)
            finally:
                session.close()
        self.assertEqual(result.backend, "lsp")
        self.assertEqual(len(result.definitions), 1)
        self.assertEqual(len(result.references), 2)
        self.assertIn("LSP 符号索引", result.note)

    def test_dead_server_falls_back_to_ast_with_honest_note(self):
        with tempfile.TemporaryDirectory() as root:
            session = symbols._LspSession(
                root, command=[sys.executable, "-c", "import sys; sys.exit(1)"])
            with mock.patch.object(symbols, "find_server_command", return_value=["stub"]), \
                 mock.patch.object(symbols, "get_lsp_session", return_value=session):
                result = symbols.query("whatever", root=root, with_refs=True)
        self.assertEqual(result.backend, "ast")
        self.assertIn("退回 AST", result.note)


if __name__ == "__main__":
    unittest.main()
