"""Task anchor (step 2/4) acceptance tests.

Anchor must land at a FIXED byte position in the **tail** tier, never pollute
stable, and never break "volatile is tail-only".

注意它为什么不在 context：锚点每轮都带着"当前提问前 300 字"和轮次号，
写进 system/context 就等于每轮把前缀缓存打掉（实测白读 9000 token、
2.3~3.2 秒）。0a3bea9 把它挪到了 tail，测试当时没跟着改，于是一直红着。

Drift detection is conservative: no false alarms on follow-ups with verbs.
"""
from __future__ import annotations

import os
import tempfile
import unittest

from nova_kernel.core.interfaces import AgentConfig
from nova_kernel.core.memory_manager import MemoryManager
from nova_kernel.core.prompt_builder import PromptBuilder


class TestTaskAnchor(unittest.TestCase):
    def setUp(self):
        self._old_home = os.environ.get("HOME")
        self._tmp = tempfile.mkdtemp(prefix="nova-anchor-test-")
        os.environ["HOME"] = self._tmp

    def tearDown(self):
        if self._old_home is None:
            os.environ.pop("HOME", None)
        else:
            os.environ["HOME"] = self._old_home

    def _builder(self):
        cfg = AgentConfig(workspace=self._tmp)
        return PromptBuilder(MemoryManager(self._tmp), cfg)

    def test_anchor_lands_in_tail_at_fixed_position(self):
        b = self._builder()
        before = b.build_parts(tools=[])
        b.set_task_anchor("重构 harness 意图门", 42)
        after = b.build_parts(tools=[])
        self.assertEqual(before["stable"], after["stable"], "anchor must NOT touch stable")
        self.assertEqual(before["context"], after["context"], "anchor must NOT touch context")
        self.assertIn("=== CURRENT TASK (turn 42, pinned) ===", after["tail"])
        self.assertIn("重构 harness 意图门", after["tail"])
        self.assertIn("=== END CURRENT TASK ===", after["tail"])
        # Fixed position: anchor block is the FIRST thing in the tail tier.
        self.assertTrue(after["tail"].startswith("=== CURRENT TASK"),
                        "anchor must be first in tail tier (fixed byte position)")

    def test_anchor_clear_removes_block(self):
        b = self._builder()
        b.set_task_anchor("某任务", 1)
        b.set_task_anchor("")
        parts = b.build_parts(tools=[])
        self.assertNotIn("CURRENT TASK", parts["tail"])
        self.assertNotIn("CURRENT TASK", parts["context"])

    def test_volatile_still_tail_with_anchor_set(self):
        b = self._builder()
        b.set_task_anchor("某任务", 1)
        b.set_volatile_context(["现在 17:30"])
        system = b.build([], tools=[])[0].content
        self.assertTrue(system.endswith("现在 17:30"), "volatile must remain tail")

    def test_drift_detection_conservative(self):
        # Same topic -> no drift
        self.assertFalse(PromptBuilder.check_drift(
            "继续补充这个任务的细节", "重构 harness 意图门"))
        # Clear new topic, no imperative -> drift
        self.assertTrue(PromptBuilder.check_drift(
            "顺便问下天气怎么样", "重构 harness 意图门"))
        # New topic BUT with imperative -> conservative, no drift (let intent gate handle)
        self.assertFalse(PromptBuilder.check_drift(
            "帮我写个天气预报脚本", "重构 harness 意图门"))
        # No anchor -> never drift
        self.assertFalse(PromptBuilder.check_drift("随便说什么", ""))


if __name__ == "__main__":
    unittest.main()
