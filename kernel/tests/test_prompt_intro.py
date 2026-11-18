"""「你是谁」回答回归：正面一句，不背规则、不做身份澄清。

用户类比：问「你是谁」，正常人答「我是张三」就完了，不会补一句
「我不是李四」。所以默认提示词的身份段必须只有正面的「我是 Nova」：
1. 不出现被否定的对立身份（DevAgent / 各种模型厂商名）；
2. 不出现 never / do not 这类否定式澄清；
3. 不出现配置路径、工作区、工具清单这类可以背出来的素材。
"""

from __future__ import annotations

import unittest

from nova_kernel.core.prompt_builder import PromptBuilder


def _identity_section() -> str:
    prompt = PromptBuilder._default_system_prompt(object())
    # 身份段到 Interaction 之前；后面的操作规则不算进来
    return prompt.split("Interaction:")[0]


class TestSelfIntroPrompt(unittest.TestCase):
    def test_identity_section_is_one_positive_sentence(self):
        section = _identity_section()
        self.assertIn("You are Nova", section)
        self.assertIn("我是 Nova", section)
        self.assertIn("A name is enough", section)

    def test_identity_section_has_no_contrast_or_negation(self):
        section = _identity_section().lower()
        # 对立身份 / 厂商枚举：旧版把这些写进 prompt，模型就照着复述
        for banned in (
            "devagent", "deepseek", "chatgpt", "claude", "qwen", "minimax",
            "vendor", "company", "厂商", "公司",
        ):
            self.assertNotIn(banned, section, f"身份段不该出现 {banned!r}")
        # 否定式澄清 / 可背诵的素材
        for banned in (
            "never", "do not", "don't", "禁止", "不是",
            "models.json", "workspace", "branch", "无法从", "无法验证",
        ):
            self.assertNotIn(banned, section, f"身份段不该出现 {banned!r}")

    def test_prompt_grants_self_maintenance(self):
        # Nova 可以读改自身安装（含模型配置），这条要在正文里明确给它
        prompt = PromptBuilder._default_system_prompt(object())
        self.assertIn("Self-maintenance", prompt)
        self.assertIn("apps/shell/models.json", prompt)
        self.assertIn("full file and shell access", prompt)
        self.assertIn("edit it to change the model", prompt)


if __name__ == "__main__":
    unittest.main()
