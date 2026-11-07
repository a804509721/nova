"""file_tools 的二进制判定 —— 中文注释不许被当成二进制。

现场事故：`_is_binary` 原来按"非 ASCII 字节占比 > 30%"判定，
UTF-8 的中文一个字符占 3 个字节且全部 >= 0x80，
于是只要文件里中文注释超过三成，read_file 就报
"Binary file detected"，中文项目下等于废掉读文件能力。
"""

import os
import tempfile
import unittest

from nova_kernel.tools.file_tools import _is_binary


def _write(content: bytes, suffix=".txt"):
    f = tempfile.NamedTemporaryFile(mode="wb", delete=False, suffix=suffix)
    f.write(content)
    f.close()
    return f.name


class BinaryDetectionTest(unittest.TestCase):
    def setUp(self):
        self._paths = []

    def tearDown(self):
        for p in self._paths:
            try:
                os.unlink(p)
            except OSError:
                pass

    def _mk(self, content: bytes, suffix=".txt") -> str:
        p = _write(content, suffix)
        self._paths.append(p)
        return p

    def test_pure_ascii_is_text(self):
        self.assertFalse(_is_binary(self._mk(b"const a = 1;\n")))

    def test_chinese_comments_are_text(self):
        body = "// 把标题转成 URL slug，只保留字母数字\n".encode("utf-8") * 20
        self.assertFalse(_is_binary(self._mk(body)))

    def test_all_chinese_is_text(self):
        body = "这是一整篇中文文档，没有任何英文单词。\n".encode("utf-8") * 30
        self.assertFalse(_is_binary(self._mk(body)))

    def test_js_with_chinese_comment_block(self):
        # 真实场景：源码里一小段逻辑 + 大段中文注释
        body = (
            "'use strict';\n// 规则：小写、只保留 a-z0-9\nfunction f(x) { return x; }\n"
            "// 连续分隔符统一压缩成一个短横线，首尾不许出现短横线\n"
        ).encode("utf-8")
        self.assertFalse(_is_binary(self._mk(body, ".js")))

    def test_null_bytes_are_binary(self):
        self.assertTrue(_is_binary(self._mk(b"abc\x00def")))

    def test_random_bytes_are_binary(self):
        self.assertTrue(_is_binary(self._mk(bytes(range(256)) * 4, ".bin")))

    def test_empty_file_is_text(self):
        self.assertFalse(_is_binary(self._mk(b"")))

    def test_missing_file_does_not_raise(self):
        # 读不到时不抛异常，交给上层按"文件不存在"处理
        self.assertFalse(_is_binary(os.path.join(tempfile.gettempdir(), "no-such-file-nova-xyz")))


if __name__ == "__main__":
    unittest.main()
