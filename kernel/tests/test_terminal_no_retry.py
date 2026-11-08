"""terminal 非零退出码不许被自愈器重试。

现场事故：用本地 Qwen3.8 跑评测，模型跑 `node test/slug.test.js` 拿到红，
自愈器把它当"工具故障"又重跑了两遍同一命令 —— 同样的 cwd、同样的参数，
结果必然一样，纯属把耗时翻 3 倍，而且模型看不到中间那两次。
测试红、编译失败、grep 没命中都是 0 以外的退出码，属于正常结果。
"""

import asyncio
import unittest

from nova_kernel.tools.shell_tool import ShellTool


def _run(args, timeout=60):
    tool = ShellTool()
    return asyncio.run(tool.execute(args, {"timeout": timeout}))


class TerminalNoRetryTest(unittest.TestCase):
    def test_nonzero_exit_marks_no_retry(self):
        r = _run({"command": "exit 3"})
        self.assertTrue(r.is_error)
        self.assertIn("Exit code 3", r.content)
        self.assertEqual((r.metadata or {}).get("exit_code"), 3)
        self.assertTrue((r.metadata or {}).get("no_retry"),
                        "非零退出必须标 no_retry，否则自愈器会白跑 3 遍")

    def test_failing_command_still_returns_output(self):
        # 失败命令的真实输出必须原样交回模型 —— 那才是它修代码的依据
        r = _run({"command": "echo 'boom: expected 1 got 2'; exit 1"})
        self.assertTrue(r.is_error)
        self.assertIn("boom: expected 1 got 2", r.content)
        self.assertTrue((r.metadata or {}).get("no_retry"))

    def test_success_stays_clean(self):
        r = _run({"command": "echo ok"})
        self.assertFalse(r.is_error)
        self.assertIn("ok", r.content)
        self.assertFalse((r.metadata or {}).get("no_retry", False))


if __name__ == "__main__":
    unittest.main()
