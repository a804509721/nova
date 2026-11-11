"""失败即停（断路器）回归（只依赖标准库）。

背景：同一个注定失败的操作，会被模型一路重试到迭代上限——每轮都烧
token、每轮都拿到同样的错误，最后还可能报「完成」。已修过的是「工具层
内部重试」（no_retry）和「模型请求重试」（classify_model_error），但
**工具调用层面的重复失败没有熔断**。

本文件钉住四件事：

1. 同一工具 + 同一参数，第 3 次失败触发熔断（前两次放行）
2. **参数不同不算重复**——连续读十个不存在的路径是探索，不是打转
3. 成功后计数清零——换了写法成功，之前的历史不该跟着它一辈子
4. 熔断信息要带工具名和最后一次错误，否则用户看到的只是一句「失败了」

运行：python -m unittest discover -s kernel/tests -v
"""
from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

_FAIL_FAST = Path(__file__).resolve().parents[1] / "nova_kernel" / "core" / "fail_fast.py"
_spec = importlib.util.spec_from_file_location("nova_fail_fast", _FAIL_FAST)
assert _spec and _spec.loader
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)

note_failure = _mod.note_failure
failure_key = _mod.failure_key
THRESHOLD = _mod.TOOL_FAIL_FAST_REPEAT


class RepeatFailureTest(unittest.TestCase):
    def setUp(self):
        self.counter: dict[str, int] = {}

    def test_triggers_on_threshold(self):
        args = {"path": "src/missing.js"}
        for i in range(1, THRESHOLD):
            self.assertIsNone(
                note_failure(self.counter, "read_file", args, "no such file", True),
                f"第 {i} 次不应熔断",
            )
        reason = note_failure(self.counter, "read_file", args, "no such file", True)
        self.assertIsNotNone(reason, f"第 {THRESHOLD} 次必须熔断")

    def test_reason_names_the_tool_and_the_error(self):
        args = {"command": "npm run build"}
        for _ in range(THRESHOLD):
            reason = note_failure(self.counter, "terminal", args, "exit code 1: cannot find module", True)
        self.assertIn("terminal", reason)
        self.assertIn("cannot find module", reason)
        self.assertIn("停止", reason)

    def test_different_arguments_are_different_keys(self):
        """连续读十个不存在的路径是探索，不该被熔断。"""
        for i in range(10):
            reason = note_failure(
                self.counter, "read_file", {"path": f"src/f{i}.js"}, "no such file", True
            )
            self.assertIsNone(reason, "参数不同不应累计")

    def test_success_resets_the_counter(self):
        args = {"path": "a.js"}
        note_failure(self.counter, "read_file", args, "no such file", True)
        note_failure(self.counter, "read_file", args, "no such file", True)
        self.assertIsNone(note_failure(self.counter, "read_file", args, "ok", False))
        # 成功后重新从 1 开始，而不是立刻又到阈值
        self.assertIsNone(note_failure(self.counter, "read_file", args, "no such file", True))
        self.assertIsNone(note_failure(self.counter, "read_file", args, "no such file", True))
        self.assertIsNotNone(note_failure(self.counter, "read_file", args, "no such file", True))

    def test_other_tools_are_unaffected(self):
        note_failure(self.counter, "read_file", {"path": "a"}, "err", True)
        note_failure(self.counter, "read_file", {"path": "a"}, "err", True)
        self.assertIsNone(note_failure(self.counter, "terminal", {"command": "ls"}, "err", True))


class FailureKeyTest(unittest.TestCase):
    def test_key_is_insensitive_to_dict_order(self):
        self.assertEqual(
            failure_key("read_file", {"b": 2, "a": 1}),
            failure_key("read_file", {"a": 1, "b": 2}),
        )

    def test_key_differs_by_tool_and_by_value(self):
        self.assertNotEqual(failure_key("read_file", {"p": 1}), failure_key("write_file", {"p": 1}))
        self.assertNotEqual(failure_key("read_file", {"p": 1}), failure_key("read_file", {"p": 2}))

    def test_key_survives_unserializable_arguments(self):
        class Weird:
            def __repr__(self):
                return "<weird>"

        key = failure_key("custom", {"obj": Weird()})
        self.assertIn("custom", key)
        self.assertTrue(key)


if __name__ == "__main__":
    unittest.main()
