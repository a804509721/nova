"""入参缺失必须当场拒绝，且错误码要能让外壳分清责任。

两种真实后果：

1. 外壳漏传 `message`（重构时字段改名最常见）→ 内核照样起了一轮 run：
   建会话、烧 token、给用户一个空气泡，最后报"模型没返回内容"。用户看到的是
   "AI 坏了"，实际是协议没兜住。
2. 一律回 -32603（内部错误）→ 外壳把它当成内核崩了，去杀进程重启；
   实际只要补个字段就好。所以入参错误必须是 -32602。

守的是 `handle_request` 这一层：拒绝发生在 handler 里算数之前，
`_stream_tasks` 必须还是空的——没起流就不该有流。
"""

import asyncio
import unittest

from nova_kernel.core.acp_server import (
    ACPServer, InvalidParams, JSONRPCRequest, _message_and_images, _require_str,
)


def _call(method, params, req_id=1):
    server = ACPServer()
    resp = asyncio.run(server.handle_request(
        JSONRPCRequest(method=method, params=params, id=req_id)
    ))
    return server, resp


class RequireStrTest(unittest.TestCase):
    def test_missing_raises_invalid_params(self):
        with self.assertRaises(InvalidParams):
            _require_str({}, "message")

    def test_blank_string_counts_as_missing(self):
        with self.assertRaises(InvalidParams):
            _require_str({"message": "   "}, "message")

    def test_present_passes(self):
        _require_str({"message": "改一下 a.txt"}, "message")


class RejectTest(unittest.TestCase):
    def test_chat_stream_without_message_and_images_is_rejected(self):
        server, resp = _call("chat/stream", {})
        self.assertEqual(resp.error["code"], -32602, resp.error)
        self.assertIn("message", resp.error["message"])
        # 关键：没有起流。空任务绝不该占用一个 streamId 去烧 token
        self.assertEqual(len(server._stream_tasks), 0)

    def test_images_alone_are_allowed(self):
        """只传图不传字是合法用法，不能被这条守卫误伤。"""
        message, images = _message_and_images({"message": "", "images": ["data:image/png;base64,AAA"]})
        self.assertEqual(message, "")
        self.assertEqual(len(images), 1)

    def test_empty_images_list_still_rejected(self):
        with self.assertRaises(InvalidParams):
            _message_and_images({"message": "", "images": []})

    def test_chat_cancel_without_stream_id_is_rejected(self):
        _, resp = _call("chat/cancel", {})
        self.assertEqual(resp.error["code"], -32602, resp.error)

    def test_tools_call_without_name_is_rejected(self):
        _, resp = _call("tools/call", {"arguments": {}})
        self.assertEqual(resp.error["code"], -32602, resp.error)

    def test_non_object_params_is_rejected(self):
        _, resp = _call("session/info", ["不是对象"])
        self.assertEqual(resp.error["code"], -32602, resp.error)

    def test_unknown_method_still_32601(self):
        _, resp = _call("chat/nonexistent", {})
        self.assertEqual(resp.error["code"], -32601, resp.error)


if __name__ == "__main__":
    unittest.main()
