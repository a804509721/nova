"""占位符凭据跨轮存活：<SECRET_n> 不能再是「一次性」的

现场（2026-11-18）：同一个 Gitee 令牌第一次 push 成功，第二次变成字符串本身。
根因不是用户没给对，而是 ask_user(secret=True) 收到的明文只存在本次 run 的
context["secrets"] 里，run 结束即丢；下一轮占位符就成了字面量。

修法：拿到的明文顺手存进项目钥匙串（密文落盘），每次构造 agent 时再把
`placeholder:<SECRET_n>` 读回内存映射。明文不进对话、不进日志、磁盘上是密文。

这里钉三件事：
  1. ask_user 收到 secret 时确实写进了钥匙串（键名 placeholder:<SECRET_n>）
  2. 钥匙串里存的不是明文（落盘内容是密文）
  3. 构造 agent 前能把它们读回来（load_placeholder_secrets）
"""

import asyncio
import json
import os
import tempfile
import unittest

from nova_kernel.core.credential_store import CredentialStore, load_placeholder_secrets
from nova_kernel.tools.ask_user_tool import AskUserTool


class _Ctx(dict):
    """工具 context：dict 语义即可。"""


class PlaceholderSecretPersistenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nova-secret-")
        self.store = CredentialStore(self.tmp)
        self.tool = AskUserTool()

    def _run(self, answer, ask_cb, context):
        return asyncio.run(self.tool.execute({"question": "令牌？", "secret": True}, context=context))

    def test_secret_is_written_to_keystore_and_reloadable(self):
        if not self.store.encryption_available():
            self.skipTest("环境没有加密后端（nacl/cryptography 均不可用）")

        async def ask(question, options, secret=False, **extra):
            return "ghp_demo_token_value"

        ctx = _Ctx({"ask_user": ask, "secrets": {}, "credentials": self.store})
        res = asyncio.run(self.tool.execute({"question": "令牌？", "secret": True}, ctx))

        self.assertFalse(res.is_error, res.content)
        self.assertIn("<SECRET_1>", res.content, "返回给模型的必须是占位符")
        self.assertNotIn("ghp_demo_token_value", res.content, "明文不能出现在结果里")

        # 1) 钥匙串里能按占位符取回
        entry = self.store.get("placeholder:<SECRET_1>")
        self.assertIsNotNone(entry, "secret 必须落进钥匙串")
        self.assertEqual(entry["value"], "ghp_demo_token_value")

        # 2) 磁盘上是密文
        raw = json.dumps(self.store._data, ensure_ascii=False)
        self.assertNotIn("ghp_demo_token_value", raw, "落盘内容不能有明文")

        # 3) 下次构造 agent 时能读回来
        restored = load_placeholder_secrets(self.store)
        self.assertEqual(restored.get("<SECRET_1>"), "ghp_demo_token_value")

    def test_without_keystore_it_still_works_in_run(self):
        """没有钥匙串（workspace 未知）时不能报错，只是仍然只在本次 run 内有效。"""
        async def ask(question, options, secret=False, **extra):
            return "tmp_value"

        ctx = _Ctx({"ask_user": ask, "secrets": {}})
        res = asyncio.run(self.tool.execute({"question": "令牌？", "secret": True}, ctx))
        self.assertFalse(res.is_error)
        self.assertIn("<SECRET_1>", res.content)

    def test_multi_secret_numbering_and_reload(self):
        if not self.store.encryption_available():
            self.skipTest("环境没有加密后端")

        async def ask(question, options, secret=False, **extra):
            return "value_" + str(ask.n)

        ctx = _Ctx({"ask_user": ask, "secrets": {}, "credentials": self.store})
        for i in (1, 2):
            ask.n = i
            asyncio.run(self.tool.execute({"question": "q", "secret": True}, ctx))

        restored = load_placeholder_secrets(self.store)
        self.assertEqual(restored.get("<SECRET_1>"), "value_1")
        self.assertEqual(restored.get("<SECRET_2>"), "value_2")


if __name__ == "__main__":
    unittest.main()


class CacheTokenAccountingTest(unittest.TestCase):
    """缓存命中必须记下来，否则既看不到效果、也算不准钱。

    实测：同一前缀第 3 次调用，网关返回 prompt_cache_hit_tokens=10752 / prompt=10849。
    各家字段名不同（DeepSeek vs OpenAI），这里把三种写法都钉住。
    """

    def test_maps_all_three_vendor_shapes(self):
        from nova_kernel.core.agent_loop import TokenUsage

        a = TokenUsage(); a.update({"prompt_tokens": 100, "completion_tokens": 5, "cached_tokens": 60})
        self.assertEqual(a.cached_tokens, 60)

        b = TokenUsage(); b.update({"prompt_tokens": 10849, "completion_tokens": 8, "prompt_cache_hit_tokens": 10752})
        self.assertEqual(b.cached_tokens, 10752, "DeepSeek 字段名")

        c = TokenUsage(); c.update({"prompt_tokens": 900, "completion_tokens": 3,
                                    "prompt_tokens_details": {"cached_tokens": 512}})
        self.assertEqual(c.cached_tokens, 512, "OpenAI 字段名")

        d = TokenUsage(); d.update({"prompt_tokens": 10, "completion_tokens": 1})
        self.assertEqual(d.cached_tokens, 0)
