"""grill-me 技能：装上了、能解析、能取到正文

移植自 hermes optional-skills/software-development/grill-me（MIT）。
这里只钉三件事，防止目录被清掉或 frontmatter 写坏：
  1. builtin 目录里能被扫描到
  2. enabled=true，名字是 grill-me
  3. 正文含关键机制（前沿轮次 / 建议 / 自检）
"""

import unittest

from nova_kernel.core.skills import SkillManager


class GrillMeSkillTest(unittest.TestCase):
    def setUp(self):
        self.m = SkillManager()

    def test_installed_and_enabled(self):
        s = self.m.get("grill-me")
        self.assertIsNotNone(s, "grill-me 技能没被扫描到")
        self.assertTrue(s.enabled)
        self.assertEqual(s.source, "builtin")

    def test_content_keeps_core_mechanics(self):
        body = self.m.get("grill-me").content or ""
        for key in ("前沿轮次", "➡️ 建议", "事实你自己查", "自检清单"):
            self.assertIn(key, body, f"正文缺关键段：{key}")

    def test_listed_among_builtin(self):
        names = [s.name for s in self.m.list_skills()]
        self.assertIn("grill-me", names)


if __name__ == "__main__":
    unittest.main()
