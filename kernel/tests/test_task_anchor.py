"""Task anchor (step 2/4) acceptance tests.

Anchor must land at a FIXED byte position in the context tier (right after the
stable zone), never pollute stable, and never break "volatile is tail-only".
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

    def test_anchor_lands_in_context_at_fixed_position(self):
        b = self._builder()
        before = b.build_parts(tools=[])
        b.set_task_anchor("重构 harness 意图门", 42)
        after = b.build_parts(tools=[])
        self.assertEqual(before["stable"], after["stable"], "anchor must NOT touch stable")
        self.assertIn("=== CURRENT TASK (turn 42, pinned) ===", after["context"])
        self.assertIn("重构 harness 意图门", after["context"])
        self.assertIn("=== END CURRENT TASK ===", after["context"])
        # Fixed position: anchor block is the FIRST thing in context.
        self.assertTrue(after["context"].startswith("=== CURRENT TASK"),
                        "anchor must be first in context tier (fixed byte position)")

    def test_anchor_clear_removes_block(self):
        b = self._builder()
        b.set_task_anchor("某任务", 1)
        b.set_task_anchor("")
        self.assertNotIn("CURRENT TASK", b.build_parts(tools=[])["context"])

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
