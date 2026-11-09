"""shell/git 工具的工作区边界回归测试。

事故背景（2026-11-09 架构体检 P0-1）：shell_tool 的 workdir、git_tool 的
repo_path 此前只查存在性（isdir / GitPython 自查），模型给一个工作区外的
绝对路径即可绕过整个 path-guard，对宿主任意目录执行命令/对任意仓库执行
commit/push/reset。

规则：模型显式传入的路径参数必须过 resolve_within_workspace；缺省值走
宿主注入的 workspace（信任链），不强制 resolve。
"""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from nova_kernel.tools.shell_tool import ShellTool
from nova_kernel.tools.git_tool import GitTool


def _clean_env(case):
    os.environ.pop("NOVA_ALLOW_OUTSIDE_WORKSPACE", None)
    case.addCleanup(os.environ.pop, "NOVA_ALLOW_OUTSIDE_WORKSPACE", None)


class ShellWorkdirGuardTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        os.environ["NOVA_WORKSPACE"] = self.root.name
        self.addCleanup(os.environ.pop, "NOVA_WORKSPACE", None)
        _clean_env(self)

    def _run(self, args):
        return asyncio.run(ShellTool().execute(args, {"timeout": 30}))

    def test_explicit_outside_workdir_rejected(self):
        r = self._run({"command": "echo hi", "workdir": os.path.expanduser("~")})
        self.assertTrue(r.is_error, "工作区外的显式 workdir 必须被拒")
        self.assertIn("工作区", r.content)

    def test_explicit_inside_workdir_allowed(self):
        r = self._run({"command": "echo hi", "workdir": self.root.name})
        self.assertFalse(r.is_error, "工作区内的显式 workdir 不应被拦")
        self.assertIn("hi", r.content)

    def test_default_workdir_unaffected_by_stale_env(self):
        # NOVA_WORKSPACE 指向的目录不存在时，缺省 workdir（不显式传）
        # 不应被误拦——缺省值走宿主信任链，不做 resolve
        self.root.cleanup()
        r = self._run({"command": "echo ok"})
        self.assertFalse(r.is_error, "缺省 workdir 不受 NOVA_WORKSPACE 残留影响")
        self.assertIn("ok", r.content)


class GitRepoPathGuardTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        os.environ["NOVA_WORKSPACE"] = self.root.name
        self.addCleanup(os.environ.pop, "NOVA_WORKSPACE", None)
        _clean_env(self)

    def test_explicit_outside_path_rejected(self):
        r = asyncio.run(GitTool().execute(
            {"subcommand": "status", "path": os.path.expanduser("~")}, {}))
        self.assertTrue(r.is_error, "工作区外的显式 path 必须被拒")
        self.assertIn("工作区", r.content)

    def test_outside_path_rejected_before_touching_repo(self):
        # 越界错误必须在 _get_repo 之前返回（否则 GitPython 会先打开目标仓库）
        r = asyncio.run(GitTool().execute(
            {"subcommand": "status", "path": "C:\\\\nonexistent-outside"}, {}))
        self.assertTrue(r.is_error)
        self.assertIn("工作区", r.content)


if __name__ == "__main__":
    unittest.main()
