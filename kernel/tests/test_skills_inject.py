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


class SkillIndexTest(unittest.TestCase):
    """2026-11-18：全文注入改索引注入（7653 → 660 字符）。

    背景：7 个技能全文占系统提示 37%，而单次任务平均只用 1 个。
    改成「索引常驻 + load_skill 按需拉正文」后，实测前缀 20674 → 13681 字符（-33.8%）。
    这里钉住四件事，防止有人"顺手"改回全文：
      1. 索引只含名字/摘要/标签，不含任何技能正文
      2. 索引显著小于全文（不超过 1/5）
      3. load_skill 能拉到正文；名字不存在时报错并给出可用列表
      4. acp_server 默认走索引，全文注入必须靠 NOVA_SKILLS_FULL=1 显式回退
    """

    def setUp(self):
        from nova_kernel.core.skills import SkillManager

        self.sm = SkillManager()
        self.sm.scan()

    def test_index_is_much_smaller_than_full(self):
        full = self.sm.get_active_content()
        idx = self.sm.get_index_content()
        self.assertTrue(idx, "索引不能为空（否则技能彻底失效）")
        self.assertLess(len(idx), len(full) / 5, f"索引 {len(idx)} 应远小于全文 {len(full)}")

    def test_index_has_names_but_no_bodies(self):
        idx = self.sm.get_index_content()
        for name in ("git-workflow", "grill-me"):
            self.assertIn(f"`{name}`", idx, "索引必须能被 load_skill 用的确切名字")
        # 正文标记不该出现在索引里
        self.assertNotIn("# Git Workflow Skill", idx, "索引不能夹带正文")
        self.assertIn("load_skill", idx, "索引要告诉模型怎么取正文")

    def test_load_skill_returns_body(self):
        import asyncio

        from nova_kernel.tools import LoadSkillTool

        tool = LoadSkillTool()
        res = asyncio.run(tool.execute({"name": "git-workflow"}, {}))
        self.assertFalse(res.is_error)
        self.assertIn("Conventional Commits", res.content)
        self.assertEqual(res.metadata.get("skill"), "git-workflow")

    def test_load_skill_unknown_name_errors_with_candidates(self):
        import asyncio

        from nova_kernel.tools import LoadSkillTool

        res = asyncio.run(LoadSkillTool().execute({"name": "no-such-skill"}, {}))
        self.assertTrue(res.is_error)
        self.assertIn("可用", res.content)

    def test_acp_server_defaults_to_index(self):
        from nova_kernel.core import acp_server

        src = inspect.getsource(acp_server)
        self.assertIn("get_index_content", src, "默认必须注入索引")
        self.assertIn("NOVA_SKILLS_FULL", src, "全文注入要留显式回退开关")
        # 默认值必须是索引：出现 "NOVA_SKILLS_FULL", "0" 的组合
        self.assertIn('os.environ.get("NOVA_SKILLS_FULL", "0")', src)

    def test_load_skill_is_core_tool(self):
        """load_skill 必须常驻，否则索引指过去是个死链（要两跳才能用）。"""
        from nova_kernel.core import acp_server

        src = inspect.getsource(acp_server)
        self.assertIn("LoadSkillTool", src)


if __name__ == "__main__":
    unittest.main()
