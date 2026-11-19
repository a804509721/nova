"""大工具输出落盘：写入时截断，保住前缀缓存

为什么不是事后压缩：前缀缓存按字节比，改写历史 = 每回合让前缀变一次，
缓存全废。写入时截断只发生一次，此后该消息字节不变。

验收：
  1. 小于阈值原样返回（不动小输出）
  2. 超阈值：上下文里只留首尾，中间写明省略多少字 + 落盘路径
  3. 全文真的写进了文件，权限 600
  4. 关掉开关时完全不动
"""

import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

from nova_kernel.core.tool_output import offload_if_large


class OffloadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nova-offload-")
        self._env = {k: os.environ.get(k) for k in
                     ("NOVA_TOOL_OFFLOAD", "NOVA_TOOL_OFFLOAD_CHARS")}

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_small_output_untouched(self):
        s = "x" * 100
        self.assertEqual(offload_if_large(s, tool="terminal", root=self.tmp), s)

    def test_large_output_is_offloaded_with_pointer(self):
        body = "HEAD" + ("y" * 20000) + "TAIL"
        out = offload_if_large(body, tool="terminal", call_id="call_1", root=self.tmp)

        self.assertLess(len(out), 3000, "进上下文的必须是短版本")
        self.assertTrue(out.startswith("HEAD"))
        self.assertTrue(out.endswith("TAIL"))
        self.assertIn("完整输出已落盘", out)
        self.assertIn("read_file", out, "要告诉模型怎么取回细节")

        path = Path(out.split("完整输出已落盘：")[1].split(" ——")[0].strip())
        self.assertTrue(path.exists(), "全文必须真的落盘")
        self.assertEqual(path.read_text(encoding="utf-8"), body)
        if sys.platform != "win32":
            # Windows 没有 Unix 权限位语义，chmod(0600) 是 no-op
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, "工具输出可能有凭据，权限 600")
        # Windows 路径分隔符是反斜杠，断言前统一成正斜杠再比
        self.assertIn(".nova/tool-output", str(path).replace("\\", "/"))
        self.assertIn("terminal", path.name)

    def test_switch_off_keeps_everything(self):
        os.environ["NOVA_TOOL_OFFLOAD"] = "0"
        body = "z" * 20000
        self.assertEqual(offload_if_large(body, tool="terminal", root=self.tmp), body)


if __name__ == "__main__":
    unittest.main()
