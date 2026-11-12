"""凭据钥匙串 + 审批门槛的回归测试（只依赖标准库 + cryptography，缺失则跳过加密断言）。

对应两个实测事故：
1. 错的凭据被缓存后，"永远连不上且不再问人" —— invalidate 必须让它失效
2. 工具声明了 needs_approval 却被审批守卫按关键词无声放行 —— approval_level=always
   的工具不能靠"参数里没有危险词"逃掉

运行：cd kernel && .venv/Scripts/python.exe -m unittest discover -s tests -v
"""
from __future__ import annotations

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path

# 直接跑这个文件（不经 `pip install -e`）时也能 import 到内核包
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nova_kernel.core.acp_server import _make_approval_guard
from nova_kernel.core.credential_store import CredentialStore, ssh_target_key
from nova_kernel.tools.ask_user_tool import AskUserTool

FAKE_SECRET = "WrongPass-ForTest-001"


class _FakeToolCall:
    def __init__(self, name, arguments):
        self.name = name
        self.arguments = arguments


class _FakeTool:
    def __init__(self, level):
        self._level = level

    def approval_level(self):
        return self._level


class _FakeServer:
    def __init__(self, allow=True):
        self.asked: list[tuple[str, str | None]] = []
        self._allow = allow

    async def _ask_client_approval(self, tool_name, arguments, hit, stream_id=None):
        self.asked.append((tool_name, hit))
        return self._allow


class CredentialStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        # 主密钥目录必须注入到临时目录：真实用户目录可能不可写（受限环境/CI），
        # 而测试要验的是"加密了没有"，不是"这台机器的主目录能不能写"。
        self.store = CredentialStore(self.tmp.name, home=self.tmp.name)

    def test_target_key_is_stable(self):
        self.assertEqual(ssh_target_key("ubuntu", "124.222.124.234", 22),
                         "ssh://ubuntu@124.222.124.234:22")
        # 端口缺省按 22，和 ssh_tool 的默认值一致，否则缓存永远命中不了
        self.assertEqual(ssh_target_key("root", "h", 0), "ssh://root@h:22")

    def test_put_get_roundtrip(self):
        key = ssh_target_key("ubuntu", "1.2.3.4", 22)
        self.store.put(key, "password", FAKE_SECRET, label="ubuntu@1.2.3.4")
        got = self.store.get(key)
        self.assertIsNotNone(got)
        self.assertEqual(got["value"], FAKE_SECRET)
        self.assertEqual(got["kind"], "password")

    def test_plaintext_never_on_disk(self):
        """核心不变量：文件里不能出现明文。"""
        key = ssh_target_key("ubuntu", "1.2.3.4", 22)
        self.store.put(key, "password", FAKE_SECRET)
        raw = Path(self.store.path).read_text(encoding="utf-8")
        self.assertNotIn(FAKE_SECRET, raw)
        # 元信息仍可读（排查用），但值必须是密文
        self.assertIn("ssh://ubuntu@1.2.3.4:22", raw)

    def test_invalidate_makes_it_unusable(self):
        key = ssh_target_key("ubuntu", "1.2.3.4", 22)
        self.store.put(key, "password", FAKE_SECRET)
        self.assertTrue(self.store.invalidate(key))
        # 认证失败后必须重新问人，而不是拿同一个错口令反复重试
        self.assertIsNone(self.store.get(key))

    def test_reput_recovers_from_stale(self):
        key = ssh_target_key("ubuntu", "1.2.3.4", 22)
        self.store.put(key, "password", FAKE_SECRET)
        self.store.invalidate(key)
        self.store.put(key, "password", "correct-one")
        self.assertEqual(self.store.get(key)["value"], "correct-one")

    def test_list_targets_hides_values(self):
        self.store.put(ssh_target_key("a", "h1", 22), "password", FAKE_SECRET)
        items = self.store.list_targets()
        self.assertEqual(len(items), 1)
        self.assertNotIn("value", items[0])
        self.assertNotIn(FAKE_SECRET, str(items))

    def test_missing_key_returns_none(self):
        self.assertIsNone(self.store.get("ssh://nobody@nowhere:22"))

    def test_encryption_unavailable_fails_closed(self):
        """加密不了就**不许存**：宁可下次再问，也不能让口令明文落盘。

        真实事故：用户目录不可写 → 主密钥建不出来 → 旧实现静默写 "plain:口令"。
        """
        # 主密钥目录指向一个"父级是文件"的路径，mkdir 必然失败
        blocker = Path(self.tmp.name) / "not-a-dir"
        blocker.write_text("x", encoding="utf-8")
        broken = CredentialStore(self.tmp.name, home=str(blocker))

        self.assertFalse(broken.encryption_available())
        ok = broken.put(ssh_target_key("u", "h", 22), "password", FAKE_SECRET)
        self.assertFalse(ok, "加密不可用时 put 必须返回 False（没存）")
        # 文件里绝不能出现明文，连 plain: 标记都不能有
        p = Path(broken.path)
        if p.exists():
            raw = p.read_text(encoding="utf-8")
            self.assertNotIn(FAKE_SECRET, raw)
            self.assertNotIn("plain:", raw)
        self.assertIsNone(broken.get(ssh_target_key("u", "h", 22)))

    def test_legacy_plaintext_is_migrated_or_dropped(self):
        """旧文件里的明文条目：能加密就改写，不能就作废，绝不再当明文用。"""
        store = CredentialStore(self.tmp.name, home=self.tmp.name)
        store.path.parent.mkdir(parents=True, exist_ok=True)
        store.path.write_text(
            '{"version":1,"enc":"none","entries":{"ssh://u@h:22":'
            '{"kind":"password","label":"x","value":"plain:' + FAKE_SECRET + '","stale":false}}}',
            encoding="utf-8",
        )
        reloaded = CredentialStore(self.tmp.name, home=self.tmp.name)
        got = reloaded.get("ssh://u@h:22")
        # 迁移后仍可用（值不变），但磁盘上必须是密文
        self.assertIsNotNone(got)
        self.assertEqual(got["value"], FAKE_SECRET)
        raw = Path(reloaded.path).read_text(encoding="utf-8")
        self.assertNotIn(FAKE_SECRET, raw, "迁移后文件里不能再有明文")


class AskUserCredentialDetectionTest(unittest.TestCase):
    def test_options_never_forced_to_password(self):
        """「用哪种认证方式？密码 / 私钥」是选择题，不该变成密码框。"""
        self.assertFalse(
            AskUserTool._looks_like_credential("接下来用哪种认证方式？", ["密码登录", "本机私钥"])
        )
        # 单个选项也是选项
        self.assertFalse(AskUserTool._looks_like_credential("要不要继续？密码可能不对", ["继续"]))

    def test_free_text_about_password_is_credential(self):
        self.assertTrue(AskUserTool._looks_like_credential("请提供 ubuntu 用户的密码"))
        self.assertTrue(AskUserTool._looks_like_credential("Paste the API key"))

    def test_unrelated_free_text_is_not_credential(self):
        self.assertFalse(AskUserTool._looks_like_credential("要部署到哪个目录？"))
        self.assertFalse(AskUserTool._looks_like_credential(""))


class SSHOneShotCredentialTest(unittest.TestCase):
    """核心验收线：一次工具调用内解决凭据，失败后不再反复问人。

    之前是"调 ssh_exec 不带密码 → 认证失败 → 问人 → 再调一次"，3 个来回、3 次弹框。
    """

    def setUp(self):
        from nova_kernel.tools.ssh_tool import SSHTool

        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = CredentialStore(self.tmp.name, home=self.tmp.name)
        self.tool = SSHTool()
        self.asked: list[tuple[str, str]] = []
        self.failures: set[str] = set()

    def _context(self, answer="Secret-From-User", exec_result="__AUTH_FAILED__"):
        async def request_credential(target, hint="", kind="password"):
            self.asked.append((target, hint))
            return {"kind": kind, "value": answer} if answer else None

        def fake_exec(host, port, username, command, password, key_path):
            return exec_result

        self.tool._sync_exec = fake_exec  # type: ignore[method-assign]
        return {
            "workspace": self.tmp.name,
            "credentials": self.store,
            "request_credential": request_credential,
            "credential_failures": self.failures,
        }

    def _run(self, ctx, **over):
        args = {"host": "10.0.0.9", "username": "ubuntu", "command": "df -h"}
        args.update(over)
        return asyncio.run(self.tool.execute(args, ctx))

    def test_asks_once_and_caches(self):
        ctx = self._context(exec_result="[exit 0]")
        r = self._run(ctx)
        self.assertFalse(r.is_error)
        self.assertEqual(len(self.asked), 1)
        # 弹框要带目标上下文，不能只丢一个空密码框
        self.assertEqual(self.asked[0][0], "ssh://ubuntu@10.0.0.9:22")
        self.assertIn("10.0.0.9", self.asked[0][1])
        # 拿到就存起来，下一次同一个目标不再问
        self.assertEqual(self.store.get("ssh://ubuntu@10.0.0.9:22")["value"], "Secret-From-User")

        r2 = self._run(ctx)
        self.assertFalse(r2.is_error)
        self.assertEqual(len(self.asked), 1, "第二次调用不该再问")

    def test_auth_failure_invalidates_and_stops_asking(self):
        ctx = self._context()
        r = self._run(ctx)
        self.assertTrue(r.is_error)
        self.assertIn("认证失败", r.content)
        self.assertEqual(len(self.asked), 1)
        # 错的凭据不能留在库里
        self.assertIsNone(self.store.get("ssh://ubuntu@10.0.0.9:22"))

        # 同一目标再试：不再问人，直接给结论
        r2 = self._run(ctx)
        self.assertTrue(r2.is_error)
        self.assertEqual(len(self.asked), 1, "失败过就不该再问第二次")
        self.assertIn("已经因为凭据被拒失败过", r2.content)

    def test_user_skip_does_not_loop(self):
        ctx = self._context(answer=None)
        r = self._run(ctx)
        self.assertTrue(r.is_error)
        self.assertIn("没有提供", r.content)
        self._run(ctx)
        self.assertEqual(len(self.asked), 1, "用户跳过之后不该再问")

    def test_credentials_never_echoed_in_output(self):
        ctx = self._context()
        r = self._run(ctx)
        self.assertNotIn("Secret-From-User", r.content)
        self.assertNotIn("Secret-From-User", str(r.metadata))

    def test_explicit_key_path_skips_credential_prompt(self):
        ctx = self._context(exec_result="[exit 0]")
        r = self._run(ctx, key_path="/home/me/.ssh/id_ed25519")
        self.assertFalse(r.is_error)
        self.assertEqual(self.asked, [])


class NoRetryContractTest(unittest.TestCase):
    """工具显式声明 no_retry 时，自愈器不许重跑。

    现场事故：ssh 凭据被拒后返回"不要再重试同样的登录"，文案里没有任何已知
    关键词，自愈器照样重试两次 —— 每次都重新弹一次审批弹框。
    """

    def test_healer_honours_no_retry_metadata(self):
        from nova_kernel.core.interfaces import ToolResult
        from nova_kernel.core.self_healer import SelfHealer

        healer = SelfHealer(max_retries=3, retry_base_delay=0)
        calls = []

        async def execute_fn(name, args, ctx=None):
            calls.append(name)
            return ToolResult(
                content="随便一句话，不含任何已知关键词",
                is_error=True,
                metadata={"no_retry": True},
            )

        asyncio.run(healer.execute_with_healing("ssh_exec", {}, execute_fn))
        self.assertEqual(len(calls), 1, "声明了 no_retry 就不该重跑")

    def test_healer_still_retries_ordinary_failures(self):
        from nova_kernel.core.interfaces import ToolResult
        from nova_kernel.core.self_healer import SelfHealer

        healer = SelfHealer(max_retries=3, retry_base_delay=0)
        calls = []

        async def execute_fn(name, args, ctx=None):
            calls.append(name)
            return ToolResult(content="something blew up", is_error=True)

        asyncio.run(healer.execute_with_healing("x", {}, execute_fn))
        self.assertGreater(len(calls), 1, "没声明 no_retry 的失败仍应重试")


class ApprovalGuardTest(unittest.TestCase):
    def _guard(self, level, mode="danger", patterns=None):
        server = _FakeServer()
        tools = {"ssh_exec": _FakeTool(level), "terminal": _FakeTool(level)}
        guard = _make_approval_guard(server, mode, patterns, "s1", tools.get)
        return guard, server

    def _run(self, guard, call):
        return asyncio.run(guard(call))

    def test_danger_mode_still_skips_harmless_writes(self):
        """普通工具没命中关键词就别打扰用户，否则每条命令都弹框。"""
        guard, server = self._guard("danger")
        ok = self._run(guard, _FakeToolCall("terminal", {"command": "ls -la"}))
        self.assertTrue(ok)
        self.assertEqual(server.asked, [])

    def test_always_level_tool_cannot_skip_approval(self):
        """ssh_exec 声明 always：参数里没有危险词也必须问。"""
        guard, server = self._guard("always")
        ok = self._run(guard, _FakeToolCall("ssh_exec", {"host": "1.2.3.4", "command": "df -h"}))
        self.assertTrue(ok)
        self.assertEqual(len(server.asked), 1)
        # 授权单位是工具，不是这条命令：否则"永久允许"换个命令参数就失效
        self.assertEqual(server.asked[0], ("ssh_exec", "tool:ssh_exec"))

    def test_keyword_hit_still_asks(self):
        guard, server = self._guard("danger", patterns=[r"rm\s+-rf"])
        ok = self._run(guard, _FakeToolCall("terminal", {"command": "rm -rf /tmp/x"}))
        self.assertTrue(ok)
        self.assertEqual(server.asked, [("terminal", r"rm\s+-rf")])

    def test_deny_mode_rejects_on_hit_without_asking(self):
        guard, server = self._guard("danger", mode="deny", patterns=[r"rm\s+-rf"])
        self.assertFalse(self._run(guard, _FakeToolCall("terminal", {"command": "rm -rf x"})))
        self.assertTrue(self._run(guard, _FakeToolCall("terminal", {"command": "ls"})))
        self.assertEqual(server.asked, [])

    def test_user_denial_is_respected(self):
        server = _FakeServer(allow=False)
        tools = {"ssh_exec": _FakeTool("always")}
        guard = _make_approval_guard(server, "danger", None, "s1", tools.get)
        self.assertFalse(self._run(guard, _FakeToolCall("ssh_exec", {"host": "h"})))

    def test_missing_lookup_degrades_to_keyword_only(self):
        """没有 tool_lookup 时不炸，退化回纯关键词判定。"""
        server = _FakeServer()
        guard = _make_approval_guard(server, "danger", None, "s1", None)
        self.assertTrue(self._run(guard, _FakeToolCall("ssh_exec", {"host": "h"})))
        self.assertEqual(server.asked, [])


if __name__ == "__main__":
    unittest.main()
