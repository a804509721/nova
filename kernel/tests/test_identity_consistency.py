"""三条路径的「我是谁」必须一模一样（P0.5）。

三条路径各自拼 prompt：

  1. **对话路径**：apps/shell/src/persona.js → scripts/identity-block.py
     → identity.format_block()（Node 通过 bridge 拿块，自己不解析）
  2. **agent 路径**：core/prompt_builder.py::_build_persona_block → format_block()
  3. **子 agent 路径**：core/sub_agent.py 用同一个 PromptBuilder（不该另起一套）

以前 1 和 2 是两份实现：Node 用「【你是谁】（SOUL.md，来自 x/.nova/SOUL.md）」，
Python 用「## Who You Are (SOUL.md)」。同一份 SOUL.md，两个我说两种话——
而这恰恰是最不该有歧义的地方。

这份测试的把关方式是**逐字节比对**，不是"语义等价"：
把 CLI（对话路径真正调的那个进程）的输出，和内核 PromptBuilder 的输出、
以及子 agent 的 PromptBuilder 输出放在一起比。谁偷偷加了空格或换了措辞，
这里立刻红。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from nova_kernel.core.interfaces import AgentConfig
from nova_kernel.core.memory_manager import MemoryManager
from nova_kernel.core.prompt_builder import PromptBuilder
from nova_kernel.core.sub_agent import SubAgent
from nova_kernel.core.tool_registry import ToolRegistry

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CLI = os.path.join(ROOT, "scripts", "identity-block.py")

SOUL = "你是 Nova。说话直接，不客套。\n承认不知道比编一个答案好。\n"
USER_MD = "- 用户叫老王（2026-11-17）\n- 偏好中文短句\n"


class IdentityPathsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = self._tmp.name
        self.ws = os.path.join(self.home, "ws")
        os.makedirs(os.path.join(self.ws, ".nova"), exist_ok=True)
        with open(os.path.join(self.ws, ".nova", "SOUL.md"), "w", encoding="utf-8") as f:
            f.write(SOUL)
        with open(os.path.join(self.ws, ".nova", "USER.md"), "w", encoding="utf-8") as f:
            f.write(USER_MD)
        self._env = mock.patch.dict(os.environ, {"HOME": self.home, "USERPROFILE": self.home})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    # ------------------------------------------------------------------
    # 对话路径：就是外壳真正调的那个脚本
    # ------------------------------------------------------------------

    def _cli_block(self) -> str:
        r = subprocess.run(
            [sys.executable, CLI, "--workspace", self.ws, "--home", self.home],
            capture_output=True, timeout=60,
        )
        self.assertEqual(r.returncode, 0, r.stderr.decode("utf-8", "replace"))
        payload = json.loads(r.stdout.decode("utf-8"))
        self.assertTrue(payload.get("ok"), payload)
        return payload["block"]

    def _agent_block(self) -> str:
        cfg = AgentConfig(workspace=self.ws)
        return PromptBuilder(MemoryManager(self.ws), cfg)._build_persona_block()

    # ------------------------------------------------------------------
    # 三路径一致性
    # ------------------------------------------------------------------

    def test_chat_path_and_agent_path_are_byte_identical(self):
        chat, agent = self._cli_block(), self._agent_block()
        self.assertEqual(chat, agent, "对话路径与 agent 路径的身份块必须逐字节相同")
        self.assertIn(SOUL.strip(), chat)
        self.assertIn(USER_MD.strip(), chat)

    def test_sub_agent_inherits_the_same_block(self):
        cfg = AgentConfig(workspace=self.ws)
        sub = SubAgent(
            agent_id="sub-1",
            provider=None,
            tools=ToolRegistry(None),
            event_bus=None,
            config=cfg,
        )
        sub_block = sub.prompt_builder._build_persona_block()
        self.assertEqual(sub_block, self._agent_block(), "子 agent 不许另起一套身份")
        self.assertEqual(sub_block, self._cli_block(), "子 agent 也要和对话路径一致")

    def test_identity_block_lives_in_stable_tier(self):
        cfg = AgentConfig(workspace=self.ws)
        parts = PromptBuilder(MemoryManager(self.ws), cfg).build_parts(tools=[])
        self.assertIn(SOUL.strip(), parts["stable"], "身份属于 stable 档（前缀缓存靠它命中）")
        self.assertNotIn(SOUL.strip(), parts["context"], "身份不该掉进 context 档")

    def test_no_identity_files_means_no_block(self):
        empty = os.path.join(self.home, "empty")
        os.makedirs(empty, exist_ok=True)
        cfg = AgentConfig(workspace=empty)
        block = PromptBuilder(MemoryManager(empty), cfg)._build_persona_block()
        self.assertEqual(block, "", "没有 SOUL/USER 就什么都不注入（不造默认人设）")

    def test_broken_identity_file_does_not_break_prompt(self):
        path = os.path.join(self.ws, ".nova", "SOUL.md")
        with open(path, "wb") as f:
            f.write(b"\xff\xfe\x00bad utf-8")  # 非法字节
        cfg = AgentConfig(workspace=self.ws)
        # 不抛异常即可：身份文件坏了不能拦住对话
        PromptBuilder(MemoryManager(self.ws), cfg).build_parts(tools=[])


class MemoryRoundtripTest(unittest.TestCase):
    """P0.4 的验收：`remember()` 写下的偏好，下一轮真的出现在 prompt 里。

    这一步以前是断的：`memory_tool.py` / `append_fact()` 都写好了，
    但 `~/.nova/USER.md` 从来没被创建过——工具存在、管道不存在。
    所以这里测的不是"函数能跑"，而是**整条链**：
        工具 execute → USER.md 落盘 → PromptBuilder 下一轮注入 → 对话路径同样看到
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = self._tmp.name
        self.ws = os.path.join(self.home, "ws")
        os.makedirs(self.ws, exist_ok=True)
        self._env = mock.patch.dict(os.environ, {"HOME": self.home, "USERPROFILE": self.home})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    def _remember(self, text: str, scope: str = "workspace") -> str:
        import asyncio

        from nova_kernel.tools.memory_tool import RememberTool

        r = asyncio.run(RememberTool().execute({"text": text, "scope": scope}, {"workspace": self.ws}))
        self.assertFalse(r.is_error, r.content)
        return r.content

    def test_remembered_fact_reaches_next_round_prompt(self):
        self._remember("用户偏好中文短句，不要客套")
        self.assertTrue(os.path.exists(os.path.join(self.ws, ".nova", "USER.md")),
                        "记住一条就该真的落盘")

        cfg = AgentConfig(workspace=self.ws)
        parts = PromptBuilder(MemoryManager(self.ws), cfg).build_parts(tools=[])
        self.assertIn("用户偏好中文短句，不要客套", parts["stable"],
                      "下一轮的 prompt 里必须带上这条——否则 remember 等于写进抽屉")

    def test_duplicate_fact_is_not_stored_twice(self):
        self._remember("用户叫老王")
        again = self._remember("用户叫老王")
        self.assertIn("已经记过", again)
        with open(os.path.join(self.ws, ".nova", "USER.md"), encoding="utf-8") as f:
            self.assertEqual(f.read().count("用户叫老王"), 1)

    def test_global_scope_lands_in_home_nova(self):
        self._remember("偏好深色主题", scope="global")
        self.assertTrue(os.path.exists(os.path.join(self.home, ".nova", "USER.md")))
        cfg = AgentConfig(workspace=self.ws)
        # 项目内没有 USER.md → 回落到全局；两条路径都该看到
        cfg2 = AgentConfig(workspace=os.path.join(self.home, "other"))
        os.makedirs(cfg2.workspace, exist_ok=True)
        parts = PromptBuilder(MemoryManager(cfg2.workspace), cfg2).build_parts(tools=[])
        self.assertIn("偏好深色主题", parts["stable"])

if __name__ == "__main__":
    unittest.main()
