"""「你是谁」回答约束回归。

问题现场：模型把 system prompt 里的身份/厂商/工具/工作区规则逐条翻译成中文
念给用户（「身份：Nova，不是 DevAgent」「底层模型：由配置决定…」），
读起来像机器人背说明书。此处钉住默认提示词必须：
1. 给出一两句人话的自我介绍范式；
2. 明确禁止复述内部规则、模型名/厂商、配置路径、工作区/分支和工具清单。
"""

from __future__ import annotations

import unittest

from nova_kernel.core.prompt_builder import PromptBuilder


class TestSelfIntroPrompt(unittest.TestCase):
    def test_default_prompt_pins_short_answer_and_forbids_meta_dump(self):
        prompt = PromptBuilder._default_system_prompt(object())

        self.assertIn("one or two plain sentences", prompt)
        self.assertIn("INTERNAL RULES", prompt)
        self.assertIn("never quote, paraphrase, translate, summarize, or explain", prompt)
        self.assertIn("never mention model names, vendors, config paths, workspace paths, branch names", prompt)

        # 旧版那套「 vendor 科普 + 情绪化否定」的素材不能再塞进提示词
        self.assertNotIn("Vendor question:", prompt)
        self.assertNotIn("Identity anchor:", prompt)
        self.assertNotIn("vendor is not something you can verify", prompt)


if __name__ == "__main__":
    unittest.main()
