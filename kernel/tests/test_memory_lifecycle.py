"""G1-M2-A / M3-D 验收测试：记忆从「抽出来」到「被淘汰」的整条链路。

覆盖的四个假设，全是之前**没有**保证的：

1. 自动抽取真的落盘了（原实现 auto_extract 没有调用点，抽了也只活在内存里）
2. 抽出来的条目记得自己从哪个会话来的（否则撤销时无从判断可信度）
3. 淘汰不再只看 priority+年龄（会把高频命中的条目和无用条目一起扔掉）
4. 硬约束类标签永不被淘汰，无论多老、多没被用过
"""

from __future__ import annotations

import os
import tempfile
import time
import unittest
from unittest.mock import patch

from nova_kernel.core.memory_manager import MemoryEntry, MemoryLayer, MemoryManager
from nova_kernel.core.memory_retrieval import (
    FACT_TTL_DAYS,
    prune_plan,
    retention_score,
)

DAY = 86400.0


class RetentionScoreTest(unittest.TestCase):
    def test_pinned_is_infinite(self):
        e = MemoryEntry(text="硬约束：不许改 USER.md 称呼", tags=["constraint"], priority=1)
        self.assertEqual(retention_score(e), float("inf"))

    def test_frequently_hit_beats_high_priority_cold(self):
        now = time.time()
        cold = MemoryEntry(text="cold", tags=["fact"], priority=5, created_at=now - 300 * DAY)
        hot = MemoryEntry(text="hot", tags=["fact"], priority=0, created_at=now - 5 * DAY)
        for _ in range(10):
            hot.touch(now - DAY)
        self.assertGreater(retention_score(hot, now), retention_score(cold, now))

    def test_neutral_entries_do_not_go_negative(self):
        now = time.time()
        e = MemoryEntry(text="x", tags=["fact"], created_at=now - 3650 * DAY)
        self.assertGreaterEqual(retention_score(e, now), 0.0)


class PrunePlanTest(unittest.TestCase):
    def test_stale_fact_dropped_pinned_kept(self):
        now = time.time()
        stale = MemoryEntry(text="旧偏好", tags=["preference"], created_at=now - 200 * DAY)
        pinned = MemoryEntry(text="称呼用户为陛下", tags=["constraint"], created_at=now - 200 * DAY)
        keep, drop = prune_plan([stale, pinned], ttl_days=FACT_TTL_DAYS, now=now)
        self.assertEqual([e.text for e in drop], ["旧偏好"])
        self.assertEqual([e.text for e in keep], ["称呼用户为陛下"])

    def test_used_entry_survives_ttl(self):
        """去年创建、但上周还命中过 —— 不能算过期。"""
        now = time.time()
        e = MemoryEntry(text="长期环境约定", tags=["environment"], created_at=now - 400 * DAY)
        e.touch(now - 7 * DAY)
        keep, drop = prune_plan([e], ttl_days=FACT_TTL_DAYS, now=now)
        self.assertEqual(drop, [])
        self.assertEqual(len(keep), 1)

    def test_ttl_zero_disables_time_based_cleaning(self):
        now = time.time()
        e = MemoryEntry(text="很老", tags=["fact"], created_at=now - 999 * DAY)
        keep, drop = prune_plan([e], ttl_days=0, now=now)
        self.assertEqual(drop, [])

    def test_overflow_keeps_best_scoring(self):
        now = time.time()
        entries = [MemoryEntry(text=f"e{i}", tags=["fact"], priority=i, created_at=now) for i in range(5)]
        for _ in range(10):
            entries[0].touch(now)  # 低优先级但天天用
        keep, drop = prune_plan(entries, max_entries=2, now=now)
        self.assertEqual(len(keep), 2)
        self.assertIn(entries[0], keep)
        self.assertEqual(len(drop), 3)


class EvictTest(unittest.TestCase):
    def test_layer_evict_uses_retention_not_raw_priority(self):
        """旧实现按 (-priority, created_at) 截断：priority=0 的高频条目必被扔。"""
        now = time.time()
        layer = MemoryLayer(name="t", max_entries=1)
        high_prio_cold = MemoryEntry(text="cold", tags=["fact"], priority=9, created_at=now - 400 * DAY)
        used_low_prio = MemoryEntry(text="used", tags=["fact"], priority=0, created_at=now - 10 * DAY)
        for _ in range(10):
            used_low_prio.touch(now - DAY)
        layer.entries = [high_prio_cold, used_low_prio]
        dropped = layer.evict()
        self.assertEqual([e.text for e in dropped], ["cold"])
        self.assertEqual([e.text for e in layer.entries], ["used"])


class AutoExtractPersistenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        self.ws = os.path.join(self.tmp.name, "ws")
        os.makedirs(self.home)
        os.makedirs(self.ws)
        self._env = patch.dict(os.environ, {"HOME": self.home})
        self._env.start()
        self.mem = MemoryManager(self.ws)

    def tearDown(self):
        self._env.stop()
        self.tmp.cleanup()

    def test_extracted_entry_carries_conv_origin(self):
        created = self.mem.auto_extract("我用的是 Postgres。", conv_id="conv-abc")
        self.assertTrue(created)
        self.assertTrue(all("conv:conv-abc" in e.origin for e in created))

    def test_promotable_fact_reaches_disk(self):
        """environment 在 PROMOTE_TAGS 里 → 抽到就该落盘，不是只躺在内存。"""
        self.mem.auto_extract("系统是 macOS Monterey 桌面版。", conv_id="c1")
        path = os.path.join(self.ws, ".nova", "memory.yaml")
        self.assertTrue(os.path.exists(path), "自动抽取的记忆没有落盘")
        with open(path, encoding="utf-8") as f:
            body = f.read()
        self.assertIn("macOS", body)

    def test_prune_clears_stale_but_keeps_pinned(self):
        now = time.time()
        self.mem.project.entries = [
            MemoryEntry(text="三年前的口味", tags=["preference"], created_at=now - 1000 * DAY),
            MemoryEntry(text="称呼用户为陛下", tags=["constraint"], created_at=now - 1000 * DAY),
        ]
        stats = self.mem.prune()
        self.assertEqual(stats.get("project"), 1)
        self.assertEqual([e.text for e in self.mem.project.entries], ["称呼用户为陛下"])

    def test_multi_group_pattern_does_not_crash_extraction(self):
        """code-pattern 规则有 2 个分组，findall 返回 tuple —— 曾经必崩。"""
        created = self.mem.auto_extract("函数 build_prompt() 用的是模板拼接", conv_id="c2")
        self.assertIsInstance(created, list)


if __name__ == "__main__":
    unittest.main(verbosity=2)