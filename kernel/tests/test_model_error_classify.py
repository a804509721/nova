"""模型请求错误要分类处理，别把确定性错误重试 3 遍。

现场事故：把 16K（实际生效 8192）窗口的本地 Qwen3.8 接进 Nova 后，
t07 读了 5 个文件，请求涨到 10616 token，llama.cpp 返回：

    OpenAI API error 400: request (10616 tokens) exceeds the available
    context size (8192 tokens)

内核拿同一份 messages 原样重发了 3 次（2s、4s 退避），三次都是同样的 400，
然后整轮 run 判失败。模型根本没机会压缩上下文，也没机会做任何事。
"""

import unittest

from nova_kernel.core.agent_loop import (
    classify_model_error,
    connection_error_hint,
    is_connection_error,
)


class ClassifyModelErrorTest(unittest.TestCase):
    def test_llamacpp_context_overflow(self):
        e = Exception(
            'OpenAI API error 400: {"error":{"code":400,"message":'
            '"request (10616 tokens) exceeds the available context size '
            '(8192 tokens), try increasing it","type":"exceed_context_size_error"}}'
        )
        self.assertEqual(classify_model_error(e), "overflow")

    def test_openai_context_length_exceeded(self):
        e = Exception("Error code: 400 - context_length_exceeded: too long")
        self.assertEqual(classify_model_error(e), "overflow")

    def test_auth_is_fatal(self):
        self.assertEqual(classify_model_error(Exception("401 Unauthorized: invalid api key")), "fatal")

    def test_bad_model_name_is_fatal(self):
        self.assertEqual(classify_model_error(Exception("model_not_found: qwen9")), "fatal")

    def test_plain_400_is_fatal(self):
        self.assertEqual(classify_model_error(Exception("OpenAI API error 400: bad params")), "fatal")

    def test_network_blip_is_transient(self):
        for msg in ("Connection reset by peer", "502 Bad Gateway", "Read timed out"):
            self.assertEqual(classify_model_error(Exception(msg)), "transient", msg)

    # ---- 连接被拒 vs 网络抖动：前者重试没用，必须立刻失败并说人话 ----
    # 现场事故：本地 Qwen 没启动就去发消息，内核内层重试 4 次、外层重试 3 轮，
    # 干等 30 秒后甩一句 "All connection attempts failed"，用户根本不知道
    # 是模型没开。截图里的「模型请求失败（3/3）: ... All connection attempts failed」
    # 就是这么来的。

    def test_connection_refused_is_fatal(self):
        for msg in (
            "All connection attempts failed",
            "[Errno 111] Connection refused",
            "httpx.ConnectError: [WinError 10061] 由于目标计算机积极拒绝，无法连接",
        ):
            self.assertEqual(classify_model_error(Exception(msg)), "fatal", msg)

    def test_connection_reset_stays_transient(self):
        """真·瞬时故障别误伤——reset 是会自己好的，refused 不会。"""
        self.assertFalse(is_connection_error(Exception("Connection reset by peer")))
        self.assertEqual(classify_model_error(Exception("Connection reset by peer")), "transient")

    def test_hint_for_local_endpoint_points_at_start_script(self):
        hint = connection_error_hint(
            "http://127.0.0.1:8080/v1", Exception("All connection attempts failed")
        )
        self.assertIn("127.0.0.1:8080", hint)
        self.assertIn("启动", hint)          # 要告诉用户去双击哪个脚本

    def test_hint_for_remote_endpoint_points_at_proxy(self):
        hint = connection_error_hint(
            "https://ark.cn-beijing.volces.com/api/v3", Exception("getaddrinfo failed")
        )
        self.assertIn("代理", hint)
        self.assertNotIn("启动-16K单槽", hint)


if __name__ == "__main__":
    unittest.main()
