"""沙箱策略层回归测试。

重点不是「隔离有多强」，而是**别撒谎**：后端缺失时必须如实标记 enforced=False，
且包装生成器在该档位下的 argv 语义（ro-bind / bind / unshare-net）必须正确。
"""

from __future__ import annotations

import asyncio
import os
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch as mock_patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nova_kernel.core import sandbox  # noqa: E402
from nova_kernel.core.sandbox import SandboxMode, SandboxPolicy  # noqa: E402

# 测试里的工作区路径：断言时用与 sandbox.resolve() 相同的 realpath 归一化，
# Windows 上 "/tmp/ws" 会变成 "D:\tmp\ws"，写死 POSIX 字符串会假红。
WORKSPACE_RAW = "/tmp/ws"
WORKSPACE = os.path.realpath(WORKSPACE_RAW)


@contextmanager
def fake_bwrap():
    """假装本机是 Linux 且装了 bwrap。

    detect_backend() 按 sys.platform 分支：Windows/macOS 根本不问 which，
    只 mock shutil.which 在 Windows 上永远装不出假后端，测试会假红。
    需要"有后端"语义的用例统一走这里，断言保持不变。
    """
    with mock_patch.object(sys, "platform", "linux"), \
         mock_patch.object(sandbox.shutil, "which",
                           side_effect=lambda n: "/usr/bin/" + n if n in ("bwrap", "firejail") else None):
        sandbox.detect_backend(refresh=True)
        yield


class _EnvMixin(unittest.TestCase):
    def setUp(self):
        self._saved = {k: os.environ.get(k) for k in (
            "NOVA_SANDBOX_MODE", "NOVA_SANDBOX_STRICT", "NOVA_SANDBOX_MEM_MB",
            "NOVA_SANDBOX_RLIMIT", "NOVA_SANDBOX_STRIP_SECRETS",
        )}
        for k in self._saved:
            os.environ.pop(k, None)
        sandbox.detect_backend(refresh=True)

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        sandbox.detect_backend(refresh=True)


class ModeParseTest(_EnvMixin):
    def test_默认档位是工作区可写(self):
        self.assertIs(SandboxMode.parse(None), SandboxMode.WORKSPACE_WRITE)

    def test_别名(self):
        cases = {
            "read-only": SandboxMode.READ_ONLY, "readonly": SandboxMode.READ_ONLY,
            "ro": SandboxMode.READ_ONLY, "workspace_write": SandboxMode.WORKSPACE_WRITE,
            "rw": SandboxMode.WORKSPACE_WRITE, "off": SandboxMode.FULL_ACCESS,
            "danger": SandboxMode.FULL_ACCESS, "none": SandboxMode.FULL_ACCESS,
        }
        for raw, want in cases.items():
            self.assertIs(SandboxMode.parse(raw), want, raw)

    def test_非法值保守回落到工作区可写(self):
        self.assertIs(SandboxMode.parse("yolo-whatever"), SandboxMode.WORKSPACE_WRITE)

    def test_环境变量驱动(self):
        os.environ["NOVA_SANDBOX_MODE"] = "read-only"
        self.assertIs(sandbox.resolve().mode, SandboxMode.READ_ONLY)

    def test_显式参数优先于环境(self):
        os.environ["NOVA_SANDBOX_MODE"] = "read-only"
        self.assertIs(sandbox.resolve("full-access").mode, SandboxMode.FULL_ACCESS)


class HonestDegradeTest(_EnvMixin):
    def test_full_access不声称隔离(self):
        p = sandbox.resolve("full-access")
        self.assertFalse(p.enforced)
        self.assertIsNone(p.backend)
        self.assertFalse(p.to_metadata()["sandbox_enforced"])

    def test_无后端时如实标注降级(self):
        with mock_patch.object(sandbox.shutil, "which", return_value=None):
            sandbox.detect_backend(refresh=True)
            p = sandbox.resolve("read-only")
        self.assertFalse(p.enforced, "没后端就不许说已隔离")
        self.assertTrue(p.note, "降级必须给出原因")
        md = p.to_metadata()
        self.assertEqual(md["sandbox_backend"], "none")
        self.assertFalse(md["sandbox_enforced"])
        self.assertIn("sandbox_note", md)

    def test_无后端时不生成包装命令(self):
        with mock_patch.object(sandbox.shutil, "which", return_value=None):
            sandbox.detect_backend(refresh=True)
            p = sandbox.resolve("workspace-write")
        self.assertIsNone(sandbox.build_wrapped_argv("ls", p))

    def test_describe在无后端时不撒谎(self):
        with mock_patch.object(sandbox.shutil, "which", return_value=None):
            sandbox.detect_backend(refresh=True)
            text = sandbox.describe()
        self.assertIn("无隔离后端", text)


class BwrapArgvTest(_EnvMixin):
    def _policy(self, mode) -> SandboxPolicy:
        with fake_bwrap():
            p = sandbox.resolve(mode, workspace=WORKSPACE_RAW)
        self.assertTrue(p.enforced)
        self.assertEqual(p.backend, "bwrap")
        return p

    def test_read_only整个根只读且断网(self):
        argv = sandbox.build_wrapped_argv("curl x", self._policy("read-only"))
        self.assertIn("--ro-bind", argv)
        self.assertIn("--unshare-net", argv)
        self.assertNotIn("--bind", argv, "只读档不许出现可写挂载")
        self.assertEqual(argv[-3:], ["/bin/sh", "-c", "curl x"])

    def test_workspace_write只额外开工作区(self):
        argv = sandbox.build_wrapped_argv("touch a", self._policy("workspace-write"))
        self.assertIn("--bind", argv)
        i = argv.index("--bind")
        self.assertEqual(argv[i + 1: i + 3], [WORKSPACE, WORKSPACE])
        self.assertNotIn("--unshare-net", argv, "工作区可写档不应顺手断网")

    def test_full_access不包装(self):
        with fake_bwrap():
            p = sandbox.resolve("full-access", workspace="/tmp/ws")
        self.assertIsNone(sandbox.build_wrapped_argv("ls", p))


class EnvHardenTest(_EnvMixin):
    def test_子进程拿不到Nova令牌(self):
        env = {"NOVA_TOKEN": "secret", "PATH": "/bin"}
        out = sandbox.harden_env(env, SandboxMode.WORKSPACE_WRITE)
        self.assertNotIn("NOVA_TOKEN", out)
        self.assertEqual(out["PATH"], "/bin")

    def test_只读档清掉第三方密钥(self):
        env = {"OPENAI_API_KEY": "k", "MY_API_KEY": "k2", "PATH": "/bin"}
        out = sandbox.harden_env(env, SandboxMode.READ_ONLY)
        self.assertNotIn("OPENAI_API_KEY", out)
        self.assertNotIn("MY_API_KEY", out)

    def test_可写档默认保留第三方密钥(self):
        # 清了会静默打断 ssh/git 等正常流程，用户只会以为工具坏了
        env = {"OPENAI_API_KEY": "k", "PATH": "/bin"}
        out = sandbox.harden_env(env, SandboxMode.WORKSPACE_WRITE)
        self.assertEqual(out["OPENAI_API_KEY"], "k")


class RlimitTest(_EnvMixin):
    def test_默认不设限额(self):
        self.assertEqual(sandbox.rlimit_limits(), {})
        self.assertIsNone(sandbox.make_preexec_fn())

    def test_显式配置才生效(self):
        os.environ["NOVA_SANDBOX_MEM_MB"] = "256"
        lim = sandbox.rlimit_limits()
        self.assertEqual(lim["RLIMIT_AS"], 256 * 1024 * 1024)
        if os.name != "nt":
            self.assertIsNotNone(sandbox.make_preexec_fn(lim))


class ShellToolIntegrationTest(_EnvMixin):
    def _run(self, args, ctx):
        from nova_kernel.tools.shell_tool import ShellTool
        return asyncio.run(ShellTool().execute(args, ctx))

    def test_正常执行并回填沙箱元数据(self):
        p = self._run({"command": "echo nova-sandbox-ok"},
                      {"workspace": os.getcwd()})
        self.assertIn("nova-sandbox-ok", p.content)
        self.assertIn("sandbox_mode", p.metadata)
        self.assertIn("sandbox_enforced", p.metadata)
        self.assertEqual(p.metadata["sandbox_mode"], "workspace-write")

    def test_strict只读在无后端时拒绝执行(self):
        os.environ["NOVA_SANDBOX_MODE"] = "read-only"
        os.environ["NOVA_SANDBOX_STRICT"] = "1"
        with mock_patch.object(sandbox.shutil, "which", return_value=None):
            sandbox.detect_backend(refresh=True)
            p = self._run({"command": "echo should-not-run"},
                          {"workspace": os.getcwd()})
        self.assertTrue(p.is_error)
        self.assertNotIn("should-not-run", p.content, "拒绝时不能真跑")
        self.assertFalse(p.metadata["sandbox_enforced"])

    def test_背景进程在有后端时拒绝而非裸跑(self):
        os.environ["NOVA_SANDBOX_MODE"] = "workspace-write"
        with fake_bwrap():
            p = self._run({"command": "sleep 1", "background": True},
                          {"workspace": os.getcwd()})
        self.assertTrue(p.is_error)
        self.assertIn("background", p.content)

    def test_背景进程在无后端时照常放行(self):
        p = self._run({"command": "true", "background": True}, {"workspace": os.getcwd()})
        self.assertFalse(p.is_error, p.content[:120])


if __name__ == "__main__":
    unittest.main(verbosity=2)