"""写类/执行类工具失败后不许把同一次调用重跑一遍。

现场形态（两种，都是真的会造成副作用）：
1. write_file 写成功但结果里带了告警 → 被判「可重试」→ 同一文件再写一遍。
2. terminal 跑了 `git commit` 后超时抛异常 → 重试 → 报 "nothing to commit"，
   或者真提交两次。抛异常时连 metadata 都没有，只能靠工具名判断。

读类工具（read/grep/glob）重跑无副作用，照旧允许重试。
唯一例外：本轮参数被修过（repaired_args != args），那已是一次不同的调用。
"""

import asyncio
import unittest
from unittest.mock import patch

from nova_kernel.core.interfaces import ToolResult
from nova_kernel.core.self_healer import SelfHealer, is_non_idempotent

TRANSIENT = "temporary backend failure, please try again"


def _healer():
    return SelfHealer(max_retries=3, retry_base_delay=0.0)


def _count_calls(healer, name, result=None, exc=None, args=None):
    """跑一次自愈执行，返回 (结果, 实际调用次数)。"""
    calls = []

    async def _execute(n, a, ctx=None):
        calls.append(n)
        if exc is not None:
            raise exc
        return result if result is not None else ToolResult(content="ok")

    async def _go():
        return await healer.execute_with_healing(
            name=name, args=args if args is not None else {"path": "a.txt"}, execute_fn=_execute,
        )

    result, _recovered = asyncio.run(_go())
    return result, len(calls)


class NonIdempotentClassifyTest(unittest.TestCase):
    def test_write_and_exec_tools_are_non_idempotent(self):
        for n in ("write_file", "patch_file", "edit_file", "terminal", "run_command", "git", "delete_file"):
            self.assertTrue(is_non_idempotent(n), n)

    def test_read_tools_stay_retryable(self):
        for n in ("read_file", "grep", "glob", "list_dir", "web_search"):
            self.assertFalse(is_non_idempotent(n), n)

    def test_prefix_rule_covers_new_tools(self):
        # 新加的写类工具不改名单，靠前缀也能覆盖住
        self.assertTrue(is_non_idempotent("write_json"))
        self.assertTrue(is_non_idempotent("apply_patch_v2"))
        self.assertFalse(is_non_idempotent("reader"))


class RetryBudgetTest(unittest.TestCase):
    def test_write_tool_error_is_not_retried(self):
        result, calls = _count_calls(_healer(), "write_file", result=ToolResult(content=TRANSIENT, is_error=True))
        self.assertEqual(calls, 1, "写类工具失败后被重试了，会二次落盘")
        self.assertTrue(result.is_error)

    def test_exec_tool_exception_is_not_retried(self):
        _, calls = _count_calls(_healer(), "terminal", exc=TimeoutError(TRANSIENT))
        self.assertEqual(calls, 1, "命令超时后被重试了，命令可能已经执行过")

    def test_read_tool_error_still_retries(self):
        _, calls = _count_calls(_healer(), "read_file", result=ToolResult(content=TRANSIENT, is_error=True))
        self.assertEqual(calls, 3, "读类工具不重试属于过度收紧")

    def test_repaired_args_get_one_more_shot(self):
        """参数被修过 = 一次不同的调用，允许重试。"""
        healer = _healer()
        with patch.object(healer, "repair_tool_arguments", side_effect=lambda n, a, s: {**a, "path": "fixed.txt"}):
            _, calls = _count_calls(
                healer, "write_file",
                result=ToolResult(content=TRANSIENT, is_error=True),
                args={"path": "a.txt"},
            )
        self.assertEqual(calls, 3, "参数修过还不给重试，等于把修复能力也关掉了")

    def test_write_success_returns_immediately(self):
        result, calls = _count_calls(_healer(), "write_file", result=ToolResult(content="written"))
        self.assertEqual(calls, 1)
        self.assertFalse(result.is_error)


if __name__ == "__main__":
    unittest.main()
