"""改前算影响面 —— ImpactAnalyzer 的验收测试（只用标准库）。

S4 的要求是「对真实代码跑一次，报出正确的影响面」，所以这里不 mock 依赖图，
而是造一个迷你项目（3 层 import + 1 个入口 + 1 个跨目录测试），让分析器真的
去 walk、真的去解析 import。导航错了会直接体现在断言上。

    python tests/test_impact_analyzer.py
"""

import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from nova_kernel.core.code_agent.impact_analyzer import (  # noqa: E402
    Edit,
    ImpactAnalyzer,
    RiskLevel,
)


BASE_PY = '''\
from typing import Iterable


def helper(x: int) -> int:
    """被 mid 引用。"""
    return x + 1


class Box:
    def __init__(self, items: Iterable):
        self.items = list(items)
'''

MID_PY = '''\
from pkg.base import helper


def doubled(x: int) -> int:
    return helper(helper(x))
'''

TOP_PY = '''\
from pkg.mid import doubled


def quadruple(x: int) -> int:
    return doubled(doubled(x))
'''

APP_PY = '''\
from pkg.top import quadruple


def main() -> None:
    print(quadruple(1))


if __name__ == "__main__":
    main()
'''

TEST_PY = '''\
from pkg.base import helper


def test_helper():
    assert helper(1) == 2
'''


class ImpactAnalyzerTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="impact-")
        pkg = os.path.join(self.root, "pkg")
        tests = os.path.join(self.root, "tests")
        os.makedirs(pkg)
        os.makedirs(tests)
        self._write(pkg, "__init__.py", "")
        self._write(pkg, "base.py", BASE_PY)
        self._write(pkg, "mid.py", MID_PY)
        self._write(pkg, "top.py", TOP_PY)
        self._write(pkg, "app.py", APP_PY)
        self._write(pkg, "isolated.py", "VALUE = 1\n")
        # 命名故意不完全等于 test_base.py：kernel 里就是 test_memory_lifecycle.py
        self._write(tests, "test_base_lifecycle.py", TEST_PY)

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def _write(self, d, name, content):
        with open(os.path.join(d, name), "w", encoding="utf-8") as fh:
            fh.write(content)

    def _analyze(self, rel_path, line_start=1, line_end=10 ** 9):
        return ImpactAnalyzer(self.root).analyze_edits(
            [Edit(file_path=rel_path, line_start=line_start, line_end=line_end)]
        )

    def test_direct_and_transitive_dependents(self):
        """改底层文件，中间层和顶层都要报出来，不能只报直接 import 者。"""
        report = self._analyze("pkg/base.py")
        self.assertIn("pkg/mid.py", report.affected_files)
        self.assertIn("pkg/top.py", report.affected_files)

    def test_tests_listed_separately_not_in_affected_files(self):
        """测试文件单列。混在同一份清单里，调用方还得自己再减一遍。"""
        report = self._analyze("pkg/base.py")
        self.assertIn("tests/test_base_lifecycle.py", report.affected_tests)
        self.assertNotIn("tests/test_base_lifecycle.py", report.affected_files)

    def test_entry_point_escalates_risk(self):
        """改了被入口 import 的东西 → HIGH。只数文件个数会判成 MEDIUM。"""
        report = self._analyze("pkg/base.py")
        self.assertIn("pkg/app.py", report.entry_files)
        self.assertEqual(report.risk_level, RiskLevel.HIGH)
        self.assertTrue(any("entry point" in r for r in report.recommendations))

    def test_pure_test_file_is_not_an_entry_point(self):
        """tests/ 下的文件带 `__main__` 片段也不算入口 —— 那是手跑用的。"""
        path = os.path.join(self.root, "tests", "test_base_lifecycle.py")
        with open(path, "a", encoding="utf-8") as fh:
            fh.write('\n\nif __name__ == "__main__":\n    test_helper()\n')
        report = self._analyze("pkg/base.py")
        self.assertFalse([f for f in report.entry_files if "test_" in f])

    def test_low_risk_leaf_change(self):
        """没有任何人 import 的文件 → 低风险，别整片刷成 HIGH。"""
        report = self._analyze("pkg/isolated.py")
        self.assertEqual(report.affected_files, [])
        self.assertEqual(report.risk_level, RiskLevel.LOW)

    def test_chain_reaches_entry_point(self):
        """mid→top→app：直接依赖者只有 top，但真正会断的是 app。"""
        report = self._analyze("pkg/mid.py")
        self.assertEqual(report.affected_files, ["pkg/top.py", "pkg/app.py"])
        self.assertEqual(report.risk_level, RiskLevel.HIGH)

    def test_imported_names_are_not_symbols(self):
        """`from typing import Iterable` 的 Iterable 不是这个文件的定义。

        符号表会把它收进来，报告里出现就会误导：改 base.py 的人不关心它
        引入了什么，只关心 def/class 有没有被动到。
        """
        report = self._analyze("pkg/base.py", line_start=1, line_end=20)
        names = [s["name"] for s in report.affected_symbols]
        self.assertNotIn("Iterable", names)
        self.assertIn("helper", names)

    def test_missing_file_does_not_explode(self):
        """路径不存在（打错字/已删）→ 空报告，不抛异常。"""
        report = self._analyze("pkg/nope.py")
        self.assertEqual(report.affected_files, [])
        self.assertEqual(report.risk_level, RiskLevel.LOW)

    def test_report_is_json_serializable(self):
        data = self._analyze("pkg/base.py").to_dict()
        self.assertIn(data["risk_level"], {"low", "medium", "high"})
        self.assertIsInstance(data["entry_files"], list)
        self.assertIn("pkg/mid.py", data["affected_files"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
