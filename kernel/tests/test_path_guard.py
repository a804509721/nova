"""内核文件工具的路径边界回归测试（只依赖标准库）。

运行：python -m unittest discover -s kernel/tests -v
"""
from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

_GUARD = Path(__file__).resolve().parents[1] / "nova_kernel" / "tools" / "path_guard.py"
_spec = importlib.util.spec_from_file_location("path_guard", _GUARD)
assert _spec and _spec.loader
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)
resolve = _mod.resolve_within_workspace


class _TempDir:
    """可移植的临时目录。

    不用 `tempfile.TemporaryDirectory()`：Windows 上它按 0o700 建目录，
    在受限令牌（沙箱/服务账户）下会造出"自己都进不去"的目录——往里建子目录
    直接 PermissionError，清理时也删不掉。同一个坑在 pip 安装、截图落盘、
    快照目录上都踩过。`os.makedirs` 没有这个问题。
    """

    def __init__(self, prefix="nova-pathguard-"):
        import uuid
        self.name = os.path.join(tempfile.gettempdir(), prefix + uuid.uuid4().hex[:8])
        os.makedirs(self.name)

    def cleanup(self):
        import shutil
        shutil.rmtree(self.name, ignore_errors=True)


class PathGuardTest(unittest.TestCase):
    def setUp(self):
        self.root = _TempDir()
        self.addCleanup(self.root.cleanup)
        os.environ[_mod.ENV_ROOT] = self.root.name
        # 环境变量必须随测试还原，否则会泄漏给同进程后续测试：
        # NOVA_WORKSPACE 残留会让 shell/git 工具把缺省 "." 解析到已删除的
        # 临时目录；ENV_OPT_OUT 残留=1 更会让后续所有边界防护静默失效。
        self.addCleanup(os.environ.pop, _mod.ENV_ROOT, None)
        os.environ.pop(_mod.ENV_OPT_OUT, None)
        self.addCleanup(os.environ.pop, _mod.ENV_OPT_OUT, None)

    def test_relative_path_inside(self):
        self.assertEqual(
            resolve("src/app.py"),
            os.path.realpath(os.path.join(self.root.name, "src", "app.py")),
        )

    def test_absolute_path_inside(self):
        target = os.path.join(self.root.name, "notes.txt")
        self.assertEqual(resolve(target), os.path.realpath(target))

    def test_parent_traversal_blocked(self):
        with self.assertRaises(ValueError):
            resolve("../../etc/passwd")

    def test_absolute_outside_blocked(self):
        outside = os.path.join(tempfile.gettempdir(), "outside-nova.txt")
        with self.assertRaises(ValueError):
            resolve(outside)

    def test_tilde_expansion_blocked(self):
        with self.assertRaises(ValueError):
            resolve("~/.ssh/id_rsa")

    def test_symlink_escape_blocked(self):
        link = os.path.join(self.root.name, "link")
        try:
            os.symlink(tempfile.gettempdir(), link, target_is_directory=True)
        except (OSError, NotImplementedError):
            self.skipTest("当前环境不支持创建符号链接")
        with self.assertRaises(ValueError):
            resolve(os.path.join(link, "secret.txt"))

    def test_explicit_opt_out(self):
        os.environ[_mod.ENV_OPT_OUT] = "1"
        outside = os.path.join(tempfile.gettempdir(), "outside-nova.txt")
        self.assertEqual(resolve(outside), os.path.realpath(outside))


if __name__ == "__main__":
    unittest.main()
