"""post_edit 语言级诊断（G4-D）回归测试（只依赖标准库）。

ruff / tsc 相关用例在工具缺失时跳过——「没装」不是错，
这是 post_edit 的降级哲学：诊断永远不能变成新的故障点。
运行：python -m unittest discover -s kernel/tests -v
"""
from __future__ import annotations

import asyncio
import importlib.util
import os
import sys
import unittest
from pathlib import Path

_KERNEL = Path(__file__).resolve().parents[1]
_POST_EDIT = _KERNEL / "nova_kernel" / "core" / "post_edit.py"
_spec = importlib.util.spec_from_file_location("post_edit", _POST_EDIT)
assert _spec and _spec.loader
post_edit = importlib.util.module_from_spec(_spec)
sys.modules["post_edit"] = post_edit
_spec.loader.exec_module(post_edit)

EditVerifier = post_edit.EditVerifier
VerifyResult = post_edit.VerifyResult


class _Ws:
    """可移植临时目录（同 test_path_guard._TempDir：不用 TemporaryDirectory，
    Windows 受限令牌下 0o700 目录会把自己锁在外面）。"""

    def __init__(self, prefix="nova-postedit-"):
        import tempfile
        import uuid
        self.name = os.path.join(tempfile.gettempdir(), prefix + uuid.uuid4().hex[:8])
        os.makedirs(self.name)

    def cleanup(self):
        import shutil
        shutil.rmtree(self.name, ignore_errors=True)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.cleanup()


def _make_verifier(root: str) -> EditVerifier:
    # analyze_impact=False：影响面分析是另一条链路的事，本文件只测语言级诊断
    return EditVerifier(root, enabled=True, analyze_impact=False)


def _write(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def _ruff_on_path() -> bool:
    import shutil
    return shutil.which("ruff") is not None


class LangDiagSwitchTests(unittest.TestCase):
    """开关语义：默认开；NOVA_LANG_DIAG=0 关；关掉后 _lang_check 直接 None。"""

    def _set_env(self, value):
        old = os.environ.get("NOVA_LANG_DIAG")
        if value is None:
            os.environ.pop("NOVA_LANG_DIAG", None)
        else:
            os.environ["NOVA_LANG_DIAG"] = value
        return old

    def _restore_env(self, old):
        if old is None:
            os.environ.pop("NOVA_LANG_DIAG", None)
        else:
            os.environ["NOVA_LANG_DIAG"] = old

    def test_enabled_by_default(self):
        with _Ws() as ws:
            old = self._set_env(None)
            try:
                self.assertTrue(_make_verifier(ws.name).lang_diag_enabled)
            finally:
                self._restore_env(old)

    def test_env_zero_disables(self):
        with _Ws() as ws:
            old = self._set_env("0")
            try:
                self.assertFalse(_make_verifier(ws.name).lang_diag_enabled)
            finally:
                self._restore_env(old)

    def test_env_variants_disable(self):
        with _Ws() as ws:
            for v in ("false", "no", "off"):
                old = self._set_env(v)
                try:
                    self.assertFalse(
                        _make_verifier(ws.name).lang_diag_enabled, msg=v
                    )
                finally:
                    self._restore_env(old)

    def test_disabled_lang_check_returns_none(self):
        with _Ws() as ws:
            v = _make_verifier(ws.name)
            v.lang_diag_enabled = False
            p = os.path.join(ws.name, "x.py")
            _write(p, "import os\n")
            self.assertIsNone(v._lang_check(p))


class RuffTests(unittest.TestCase):

    @unittest.skipUnless(_ruff_on_path(), "ruff 未安装，跳过（缺工具不是错）")
    def test_unused_import_flagged(self):
        with _Ws() as ws:
            v = _make_verifier(ws.name)
            p = os.path.join(ws.name, "bad.py")
            _write(p, "import os\n\n\ndef main():\n    return 1\n")
            errs = v._ruff_check(p)
            self.assertIsInstance(errs, list)
            self.assertTrue(errs, "ruff 应报出未使用的 import")
            self.assertIn("bad.py", errs[0])

    @unittest.skipUnless(_ruff_on_path(), "ruff 未安装，跳过（缺工具不是错）")
    def test_clean_file_returns_none(self):
        with _Ws() as ws:
            v = _make_verifier(ws.name)
            p = os.path.join(ws.name, "clean.py")
            _write(p, "import os\n\n\ndef main():\n    return bool(os.sep)\n")
            self.assertIsNone(v._ruff_check(p))

    def test_ruff_missing_returns_none(self):
        with _Ws() as ws:
            v = _make_verifier(ws.name)
            orig = post_edit.shutil.which
            post_edit.shutil.which = (
                lambda name: None if name == "ruff" else orig(name)
            )
            try:
                p = os.path.join(ws.name, "a.py")
                _write(p, "x = 1\n")
                self.assertIsNone(v._ruff_check(p))
            finally:
                post_edit.shutil.which = orig


class TscTests(unittest.TestCase):

    def test_no_tsconfig_returns_none(self):
        with _Ws() as ws:
            v = _make_verifier(ws.name)
            p = os.path.join(ws.name, "src", "a.ts")
            _write(p, "const x: number = 1;\n")
            self.assertIsNone(v._tsc_check(p))

    def test_tsconfig_but_no_local_typescript_returns_none(self):
        with _Ws() as ws:
            _write(os.path.join(ws.name, "tsconfig.json"), "{}\n")
            v = _make_verifier(ws.name)
            p = os.path.join(ws.name, "src", "a.ts")
            _write(p, "const x: number = 1;\n")
            self.assertIsNone(v._tsc_check(p))

    def test_js_file_never_gets_tsc(self):
        # JS 刻意不做语言级诊断（eslint 依赖项目配置）
        with _Ws() as ws:
            _write(os.path.join(ws.name, "tsconfig.json"), "{}\n")
            v = _make_verifier(ws.name)
            p = os.path.join(ws.name, "src", "a.js")
            _write(p, "const x = 1;\n")
            self.assertIsNone(v._lang_check(p))


class VerifyWiringTests(unittest.TestCase):
    """端到端：verify() 必须把语言诊断并进结果，空结果闸门必须认 lang_errors。"""

    def test_lang_errors_flow_through_verify(self):
        with _Ws() as ws:
            v = _make_verifier(ws.name)
            rel = "m.py"
            _write(os.path.join(ws.name, rel), "value = 1\n")
            v._lang_check = lambda path: ["m.py:1:1: F401 fake 诊断"]

            result = asyncio.run(v.verify([rel]))
            self.assertIsNotNone(result)
            self.assertEqual(result.syntax_errors, [])
            self.assertEqual(result.lang_errors, ["m.py:1:1: F401 fake 诊断"])
            self.assertIn("语言诊断", result.to_tool_text())

    def test_syntax_error_blocks_lang_diag(self):
        # 语法都错了就轮不到语言级诊断（顺序纪律：先语法后语义）
        with _Ws() as ws:
            v = _make_verifier(ws.name)
            rel = "m.py"
            _write(os.path.join(ws.name, rel), "def broken(:\n")
            v._lang_check = (
                lambda path: self.fail("语法错误时不应再跑语言级诊断")
            )

            result = asyncio.run(v.verify([rel]))
            self.assertIsNotNone(result)
            self.assertTrue(result.syntax_errors)
            self.assertEqual(result.lang_errors, [])


class RenderTests(unittest.TestCase):

    def test_lang_errors_rendered(self):
        r = VerifyResult(lang_errors=["a.ts(1,1): error TS2304: Cannot find name 'x'."])
        text = r.to_tool_text()
        self.assertIn("语言诊断", text)
        self.assertIn("TS2304", text)

    def test_ok_ignores_lang_errors(self):
        # lang_errors 是「应修」不是「必须修」：ok 只看语法错误
        r = VerifyResult(lang_errors=["x"])
        self.assertTrue(r.ok)

    def test_no_lang_errors_no_section(self):
        r = VerifyResult(checked_files=["a.py"])
        self.assertNotIn("语言诊断", r.to_tool_text())


if __name__ == "__main__":
    unittest.main()
