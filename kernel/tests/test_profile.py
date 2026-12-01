"""用户画像装配（G5-M3）回归测试（只依赖标准库 + pyyaml 已在内核依赖里）。

覆盖：
- build_profile_text 纯函数：空输入 / 标签标注 / 去重 / 长度截断
- MemoryManager.get_profile：global+project 两层聚合、非画像标签排除、排序
运行：python -m unittest discover -s kernel/tests -v
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

_KERNEL = Path(__file__).resolve().parents[1]
if str(_KERNEL) not in sys.path:
    sys.path.insert(0, str(_KERNEL))

from nova_kernel.core.profile import build_profile_text  # noqa: E402
from nova_kernel.core.memory_manager import MemoryManager  # noqa: E402


def entry(text, tags=None, priority=0, hits=0):
    return SimpleNamespace(text=text, tags=tags or [], priority=priority, hits=hits, created_at=1.0)


class BuildProfileTextTest(unittest.TestCase):
    def test_empty_returns_empty(self):
        self.assertEqual(build_profile_text([]), "")

    def test_any_entry_with_text_is_rendered(self):
        # 纯函数不做标签过滤（过滤是 get_profile 的职责），有文本就渲染
        out = build_profile_text([entry("普通事实", tags=["fact"])])
        self.assertIn("- 普通事实", out)

    def test_labels_and_order(self):
        out = build_profile_text([
            entry("改完即重启并报成本", tags=["preference"]),
            entry("陛下", tags=["identity"]),
        ])
        self.assertIn("## 用户画像", out)
        self.assertIn("- 改完即重启并报成本（偏好）", out)
        self.assertIn("- 陛下（身份）", out)

    def test_dedup_by_text(self):
        out = build_profile_text([
            entry("喜欢简洁", tags=["preference"]),
            entry("喜欢简洁", tags=["preference"]),
        ])
        self.assertEqual(out.count("喜欢简洁"), 1)

    def test_max_chars_cap(self):
        entries = [entry("这是一条非常长的偏好记忆第%d条" % i, tags=["preference"]) for i in range(30)]
        out = build_profile_text(entries, max_chars=200)
        self.assertLessEqual(len(out), 200 + len("## 用户画像（长期记忆自动聚合）\n"))


class ManagerProfileTest(unittest.TestCase):
    def setUp(self):
        # HOME 指向临时目录：global 层落盘不污染真实 ~/.nova
        self._old_home = os.environ.get("HOME")
        self._old_userprofile = os.environ.get("USERPROFILE")
        tmp = tempfile.mkdtemp(prefix="nova-profile-home-")
        os.environ["HOME"] = tmp
        os.environ["USERPROFILE"] = tmp
        self.home = tmp
        self.ws = tempfile.mkdtemp(prefix="nova-profile-ws-")

    def tearDown(self):
        if self._old_home is not None:
            os.environ["HOME"] = self._old_home
        else:
            os.environ.pop("HOME", None)
        if self._old_userprofile is not None:
            os.environ["USERPROFILE"] = self._old_userprofile
        else:
            os.environ.pop("USERPROFILE", None)

    def test_get_profile_aggregates_two_layers(self):
        m = MemoryManager(workspace=self.ws)
        m.add_global("改完必须报成本", tags=["preference"], priority=2)
        m.add_project("服务器内存只有 3.6G", tags=["environment"])
        out = m.get_profile()
        self.assertIn("改完必须报成本", out)
        self.assertIn("服务器内存只有 3.6G", out)

    def test_non_profile_tags_excluded(self):
        m = MemoryManager(workspace=self.ws)
        m.add_global("昨天聊了天气", tags=["fact"])
        self.assertEqual(m.get_profile(), "")

    def test_priority_and_hits_ordering(self):
        m = MemoryManager(workspace=self.ws)
        low = m.add_global("低优先级偏好", tags=["preference"], priority=0)
        high = m.add_global("高优先级偏好", tags=["preference"], priority=3)
        out = m.get_profile()
        self.assertLess(out.index("高优先级偏好"), out.index("低优先级偏好"))

    def test_empty_memory_returns_empty(self):
        m = MemoryManager(workspace=self.ws)
        self.assertEqual(m.get_profile(), "")


if __name__ == "__main__":
    unittest.main()
