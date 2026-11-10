"""terminal 挂死三连环回归：超时杀整棵进程树 / Windows 后台 kill / wait 上限。

现场事故（用户会话实录）：
1. 前台命令超时后 subprocess.run 只 kill shell 父进程，ssh/ping 孙进程继续
   持有 stdout 管道，communicate() 永久阻塞 —— worker 线程泄漏、孤儿游荡；
2. ProcessRegistry.kill 用 os.killpg，Windows 上该函数不存在，后台进程
   永远杀不掉（AttributeError）；
3. process wait 的 timeout 由模型直传，传 900 就静默阻塞 15 分钟，
   直到 run 级看门狗收尸，用户只看到一句「看门狗已自动终止」。
"""

import asyncio
import os
import time
import unittest

import nova_kernel.tools.shell_tool as st
from nova_kernel.tools.shell_tool import ProcessManagementTool, ShellTool

_IS_WIN = os.name == "nt"
# 父 shell 派生一个持有 stdout 管道的子进程：只杀父进程必然挂死
_PIPE_HOLDER_CMD = "ping -n 30 127.0.0.1" if _IS_WIN else "sleep 30 & wait"


class ForegroundTimeoutTest(unittest.TestCase):
    def test_timeout_kills_tree_and_returns_fast(self):
        tool = ShellTool()
        t0 = time.time()
        r = asyncio.run(tool.execute({"command": _PIPE_HOLDER_CMD, "timeout": 2}, {}))
        elapsed = time.time() - t0
        self.assertTrue(r.is_error)
        self.assertIn("timed out", r.content)
        # 旧实现：communicate 被孤儿卡住，靠外层 wait_for 兜底也要 timeout+15≈17s
        self.assertLess(elapsed, 12, "超时必须杀进程树并立刻返回，不能等孤儿释放管道")
        self.assertTrue((r.metadata or {}).get("no_retry"))


class BackgroundKillTest(unittest.TestCase):
    def test_kill_works_on_windows(self):
        session = st._process_registry.spawn(_PIPE_HOLDER_CMD)
        try:
            time.sleep(0.5)
            r = ProcessManagementTool()._kill_process(session.id)
            self.assertFalse(r.is_error, r.content)
            deadline = time.time() + 5
            while time.time() < deadline and session.process.poll() is None:
                time.sleep(0.2)
            self.assertIsNotNone(session.process.poll(), "kill 后父进程必须已死")
        finally:
            st._kill_tree(session.process.pid)


class WaitClampTest(unittest.TestCase):
    def test_wait_timeout_clamped(self):
        recorded = {}

        class FakeRegistry:
            def wait(self, session_id, timeout=30):
                recorded["timeout"] = timeout
                return None

        old = st._process_registry
        st._process_registry = FakeRegistry()
        try:
            r = ProcessManagementTool()._wait_process("proc_x", 9999)
        finally:
            st._process_registry = old
        self.assertEqual(recorded["timeout"], st.PROCESS_WAIT_MAX_TIMEOUT)
        self.assertIn("not found", r.content)


if __name__ == "__main__":
    unittest.main()
