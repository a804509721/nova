"""内置技能自动注入：skills= 一直没人传，等于技能没生效

现场：prompt_builder 第 132 行早就支持「## Skills & Rules」，但整个仓库
没有任何地方传 skills=，`SkillManager.get_active_content()` 一次都没被调用过。
7 个内置技能（含 grill-me）躺在磁盘上不参与推理。

这里钉三件事：
  1. PromptBuilder.build/build_parts 真的会把技能段拼进去
  2. AgentRunLoop 把 _skills_text 传给 builder（源码级契约，避免又被漏掉）
  3. 没设置时不出技能段（不偷偷扩张上下文）
"""

import inspect
import unittest

from nova_kernel.core.prompt_builder import PromptBuilder


class SkillsInjectTest(unittest.TestCase):
    def _parts(self, **kw):
        """只测技能那一段：用最小 memory/config 替身（prompt_builder 只用到 4 个字段）。"""
        from types import SimpleNamespace

        class _Memory:
            def get_context(self):
                return ""

        cfg = SimpleNamespace(rules=[], system_prompt="", workspace="")
        pb = PromptBuilder(_Memory(), cfg)
        return pb.build_parts(tools=[], **kw)

    def test_skills_section_is_built(self):
        parts = self._parts(skills="# grill-me\n对抗式拷问计划")
        blob = "\n".join(str(p) for p in parts.values()) if isinstance(parts, dict) else str(parts)
        self.assertIn("Skills & Rules", blob)
        self.assertIn("grill-me", blob)

    def test_without_skills_no_section(self):
        parts = self._parts()
        blob = "\n".join(str(p) for p in parts.values()) if isinstance(parts, dict) else str(parts)
        self.assertNotIn("Skills & Rules", blob)

    def test_build_accepts_skills(self):
        sig = inspect.signature(PromptBuilder.build)
        self.assertIn("skills", sig.parameters, "build() 必须能接受 skills=")

    def test_agent_loop_passes_skills_text(self):
        """防止再出现「参数支持但没人传」——这次是真正的接线点。"""
        from nova_kernel.core import agent_loop

        src = inspect.getsource(agent_loop.AgentRunLoop)
        self.assertIn("_skills_text", src, "AgentRunLoop 要保存技能文本")
        self.assertIn("skills=self._skills_text", src, "构建消息时必须把它传给 prompt_builder")

    def test_acp_server_injects_active_skills(self):
        from nova_kernel.core import acp_server

        src = inspect.getsource(acp_server)
        self.assertIn("get_active_content", src, "acp_server 要读启用中的技能全文")
        self.assertIn("NOVA_SKILLS_INJECT", src, "要留关闭开关")


if __name__ == "__main__":
    unittest.main()
