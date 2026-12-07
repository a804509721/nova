"""prompt 三档 {stable, context, volatile} 的验收测试（P0.2 / P0.3）。

分档不是为了好看，是为了两件能验收的事：

  1. **前缀缓存能命中**：同一个 workspace 连调两次，stable 段必须逐字节相同。
     一旦 stable 里混进了会变的东西（git 状态、时间、工作区路径），
     每轮前缀就全失效——而这件事在界面上完全看不出来，只能靠测试盯着。

  2. **人格变更可见**：改了 SOUL.md / 人设文案之后，stable 的 sha256 要变，
     并且能点出是哪一段变的（identity / tools），而不是只丢一个总哈希。

另外守住一条纪律：**改 workspace 只准动 context**，stable 一颗字节都不许动。
这条一破，"同一个 workspace 内缓存命中"就悄悄失效了。
"""

from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

from nova_kernel.core.interfaces import AgentConfig, Message, Role, Tool, ToolResult
from nova_kernel.core.memory_manager import MemoryManager
from nova_kernel.core.prompt_builder import PromptBuilder
from nova_kernel.core.prompt_fingerprint import (
    fingerprint_path,
    read_record,
    record_stable_prefix,
    sha256_text,
)


class FakeTool(Tool):
    """最小可用工具：只为拼出工具清单段。"""

    def __init__(self, name: str, desc: str = "做一件事"):
        self._name = name
        self._desc = desc

    def name(self) -> str:
        return self._name

    def description(self) -> str:
        return self._desc

    def parameters_schema(self) -> dict:
        return {"type": "object", "properties": {}}

    def needs_approval(self) -> bool:
        return False

    async def execute(self, args, context) -> ToolResult:  # pragma: no cover - 不进 prompt
        return ToolResult(content="")


def make_builder(workspace: str, rules=None) -> PromptBuilder:
    cfg = AgentConfig(workspace=workspace, rules=list(rules or []))
    return PromptBuilder(MemoryManager(workspace), cfg)


class TempHome(unittest.TestCase):
    """每个用例一个临时 home：指纹文件不许写进真实 ~/.nova。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = self._tmp.name
        self.workspace = os.path.join(self.home, "ws")
        os.makedirs(os.path.join(self.workspace, ".nova"), exist_ok=True)
        self._env = mock.patch.dict(
            os.environ,
            {"HOME": self.home, "USERPROFILE": self.home, "NOVA_HOME": self.home},
        )
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    def write_identity(self, text: str, name: str = "SOUL.md"):
        path = os.path.join(self.workspace, ".nova", name)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path


class TestStablePrefixIsStable(TempHome):
    def test_two_calls_same_workspace_produce_identical_stable(self):
        self.write_identity("你是 Nova。说话直接。")
        b = make_builder(self.workspace)
        tools = [FakeTool("read_file"), FakeTool("write_file")]

        first = b.build_parts(tools=tools)
        second = b.build_parts(tools=tools)

        self.assertEqual(first["stable"], second["stable"], "stable 必须逐字节稳定")
        self.assertEqual(first["context"], second["context"])
        self.assertGreater(len(first["stable"]), 0)

    def test_system_message_starts_with_stable(self):
        self.write_identity("你是 Nova。")
        b = make_builder(self.workspace, rules=["不要客套"])
        parts = b.build_parts(tools=[FakeTool("read_file")])
        msgs = b.build([], tools=[FakeTool("read_file")])
        system = msgs[0].content
        self.assertTrue(system.startswith(parts["stable"]),
                        "stable 必须在最前面——缓存前缀是逐字节比，不是按段挑")
        self.assertIn(parts["context"], system)

    def test_changing_workspace_only_moves_context(self):
        # 两个 workspace 放**同样**的人格文件：这样差异只可能来自工作区事实本身
        # （SOUL.md 内容不同当然该动 stable——那才是"换项目换人格"）
        self.write_identity("你是 Nova。")
        a = make_builder(self.workspace).build_parts(tools=[FakeTool("read_file")])

        other = os.path.join(self.home, "ws2")
        os.makedirs(os.path.join(other, ".nova"), exist_ok=True)
        with open(os.path.join(other, ".nova", "SOUL.md"), "w", encoding="utf-8") as f:
            f.write("你是 Nova。")
        b = make_builder(other).build_parts(tools=[FakeTool("read_file")])

        self.assertEqual(a["stable"], b["stable"], "换 workspace 不该动 stable")
        self.assertNotEqual(a["context"], b["context"], "换 workspace 必须体现在 context 里")

    def test_switching_project_persona_is_a_stable_change(self):
        # 反向守住：项目内 .nova/SOUL.md 覆盖全局 → 换项目换人格，这就是 stable 该变的时候
        self.write_identity("项目 A 的人格")
        a = make_builder(self.workspace).build_parts(tools=[])

        other = os.path.join(self.home, "ws2")
        os.makedirs(os.path.join(other, ".nova"), exist_ok=True)
        with open(os.path.join(other, ".nova", "SOUL.md"), "w", encoding="utf-8") as f:
            f.write("项目 B 的人格")
        b = make_builder(other).build_parts(tools=[])

        self.assertNotEqual(a["stable"], b["stable"], "换了人格文件就必须动 stable，否则缓存命中但人格没变")

    def test_rules_and_memory_stay_out_of_stable(self):
        self.write_identity("你是 Nova。")
        base = make_builder(self.workspace).build_parts(tools=[FakeTool("read_file")])
        with_rules = make_builder(self.workspace, rules=["先读再改"]).build_parts(tools=[FakeTool("read_file")])
        self.assertEqual(base["stable"], with_rules["stable"], "规则属于 context")
        self.assertIn("先读再改", with_rules["context"])

    def test_identity_from_soul_md_lands_in_stable(self):
        self.write_identity("我是被写在 SOUL.md 里的人设。")
        parts = make_builder(self.workspace).build_parts(tools=[])
        self.assertIn("我是被写在 SOUL.md 里的人设。", parts["stable"])
        # 格式归内核 identity.py 管，这里只确认它确实来自那条管道
        self.assertIn("## Who You Are (SOUL.md)", parts["stable"])

    def test_volatile_is_separate_and_tail_only(self):
        self.write_identity("你是 Nova。")
        b = make_builder(self.workspace)
        tools = [FakeTool("read_file")]
        before = b.build_parts(tools=tools)
        b.set_volatile_context(["现在 17:30", "用户刚刷新了页面"])
        after = b.build_parts(tools=tools)

        self.assertEqual(before["stable"], after["stable"], "volatile 不许影响 stable")
        self.assertIn("现在 17:30", after["volatile"])
        system = b.build([], tools=tools)[0].content
        self.assertTrue(system.endswith(after["volatile"]), "volatile 必须在最后——先被丢的就是它")

    def test_turn_varying_blocks_never_enter_system(self):
        """任务锚点/短期记忆每轮都变，必须走尾部。

        服务端的 KV 前缀缓存（Basalt 的 prompt-cache-root）以 system 末尾为检查点：
        system 里只要有一个字节随轮次变化，前面上万字符的缓存就全废——每轮白读
        9000 token、多花 2~3 秒。所以这条不变量必须钉住。
        """
        self.write_identity("你是 Nova。")
        b = make_builder(self.workspace)
        tools = [FakeTool("read_file")]

        first = b.build_parts(tools=tools)
        b.set_task_anchor("把登录页改成深蓝色", 1)
        b.memory.short_term.add("用户刚说过：按钮要圆角")  # 短期记忆每轮都会长
        second = b.build_parts(tools=tools)

        self.assertEqual(first["context"], second["context"],
                         "锚点与记忆都不许进 context/system，否则前缀缓存每轮报废")
        self.assertIn("把登录页改成深蓝色", second["tail"])
        self.assertIn("按钮要圆角", second["tail"])

        msgs = b.build([Message(role=Role.USER, content="帮我改登录页")], tools=tools)
        self.assertNotIn("CURRENT TASK", msgs[0].content, "system 里不许出现任务锚点")
        self.assertIn("CURRENT TASK", msgs[-1].content, "锚点仍然要进 prompt，只是位置在尾部")
        self.assertIn("按钮要圆角", msgs[-1].content, "短期记忆也走尾部")


class TestToolsMoveStable(TempHome):
    def test_tool_set_change_moves_stable(self):
        self.write_identity("你是 Nova。")
        b = make_builder(self.workspace)
        one = b.build_parts(tools=[FakeTool("read_file")])
        two = b.build_parts(tools=[FakeTool("read_file"), FakeTool("write_file")])
        self.assertNotEqual(one["stable"], two["stable"], "拉起新工具就该动 stable（缓存失效一轮，正常）")
        self.assertIn("write_file", two["stable"])

    def test_inactive_tools_are_stable_not_context(self):
        self.write_identity("你是 Nova。")
        b = make_builder(self.workspace)
        parts = b.build_parts(tools=[FakeTool("read_file")], inactive_tools=[FakeTool("ssh_exec")])
        self.assertIn("ssh_exec", parts["stable"])
        self.assertNotIn("ssh_exec", parts["context"])


class TestStableFingerprint(TempHome):
    def test_first_record_then_change_names_the_segment(self):
        first = record_stable_prefix("sha-a", {"identity": "人设 A", "tools": "工具 A"})
        self.assertTrue(first["first"])
        self.assertEqual(first["changed"], [])

        again = record_stable_prefix("sha-a", {"identity": "人设 A", "tools": "工具 A"})
        self.assertFalse(again["first"])
        self.assertEqual(again["changed"], [], "没变就不该报变更")

        changed = record_stable_prefix("sha-b", {"identity": "人设 B", "tools": "工具 A"})
        self.assertEqual(len(changed["changed"]), 1)
        self.assertIn("identity", changed["changed"][0])
        self.assertTrue(os.path.exists(fingerprint_path()))

    def test_record_is_readable_and_keeps_segment_hashes(self):
        record_stable_prefix("sha-x", {"identity": "人设", "tools": "工具"})
        rec = read_record()
        self.assertEqual(rec["sha256"], "sha-x")
        self.assertEqual(rec["segments"]["identity"], sha256_text("人设"))
        self.assertIn("updated_at", rec)

    def test_broken_file_is_treated_as_first_time(self):
        path = fingerprint_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write("{ 这不是 json")
        rec = record_stable_prefix("sha-z", {"identity": "人设"})
        self.assertTrue(rec["first"], "诊断缓存坏了要当第一次见到，不许抛")

    def test_prompt_builder_persists_fingerprint(self):
        self.write_identity("你是 Nova。")
        b = make_builder(self.workspace)
        b.build_parts(tools=[FakeTool("read_file")])
        rec = read_record()
        self.assertTrue(rec.get("sha256"), "出过 prompt 就该留下指纹")
        self.assertTrue(rec["segments"].get("identity"))
        self.assertTrue(rec["segments"].get("persona"))
        self.assertTrue(rec["segments"].get("tools"))

    def test_editing_soul_md_is_named_as_persona_change(self):
        # 这条是 P0.3 的验收：「改了 SOUL.md，要么看到 stable 变更，要么就是没生效」。
        # 只说"stable 变了"没用——要能说清是哪一段变的。
        self.write_identity("第一版人格")
        make_builder(self.workspace).build_parts(tools=[])
        before = read_record()

        self.write_identity("第二版人格")
        make_builder(self.workspace).build_parts(tools=[])
        after = read_record()

        self.assertNotEqual(before["segments"]["persona"], after["segments"]["persona"],
                            "改了 SOUL.md，persona 段的指纹必须变")
        self.assertEqual(before["segments"]["identity"], after["segments"]["identity"],
                         "人设文案没改，identity 段不该跟着动")

    def test_soul_change_is_reported_in_changed_list(self):
        # 先落一条基线（只含稳定段），再改 persona：变更清单里该只有 persona
        record_stable_prefix("sha-1", {"identity": "同一段人设", "persona": "第一版人格", "tools": "同一批工具"})
        rec = record_stable_prefix("sha-2", {"identity": "同一段人设", "persona": "第二版人格", "tools": "同一批工具"})
        named = " ".join(rec["changed"])
        self.assertIn("persona", named)
        self.assertNotIn("identity", named, "没变的段不该被点名")
        self.assertNotIn("tools", named, "没变的段不该被点名")


if __name__ == "__main__":
    unittest.main()