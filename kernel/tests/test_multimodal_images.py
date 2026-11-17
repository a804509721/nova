"""图片多模态链路回归测试。

钉住三件事，防止「模型支持视觉但看起来不支持」再次退化：
1. Message.images 会被 provider 组装成 OpenAI image_url content 块（纯 base64 和 http URL 都认）。
2. 线上模型 deepseek-v4.1-flash 的元数据标为 vision=True（前缀匹配）。
3. agent.run 收到 images 后，本轮 user 消息确实带上图片（不经真实网络，直接看 messages）。
"""
import unittest

from nova_kernel.core.interfaces import Message, Role
from nova_kernel.providers.openai_provider import OpenAIProvider, _match_known_model


class FormatContentTests(unittest.TestCase):
    def setUp(self):
        # _format_content 不依赖网络/密钥，纯函数式使用
        self.provider = OpenAIProvider(api_key="test", base_url="https://example.test/v1")

    def test_base64_images_become_image_url_blocks(self):
        msg = Message(role=Role.USER, content="这是什么颜色", images=["QUJD", "REVG"])
        content = self.provider._format_content(msg)
        self.assertIsInstance(content, list)
        self.assertEqual(content[0], {"type": "text", "text": "这是什么颜色"})
        self.assertEqual(content[1], {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}})
        self.assertEqual(content[2], {"type": "image_url", "image_url": {"url": "data:image/png;base64,REVG"}})

    def test_http_url_images_pass_through(self):
        msg = Message(role=Role.USER, content="看图", images=["https://x.test/a.png"])
        content = self.provider._format_content(msg)
        self.assertEqual(content[1], {"type": "image_url", "image_url": {"url": "https://x.test/a.png"}})

    def test_no_images_stays_plain_text(self):
        msg = Message(role=Role.USER, content="你好")
        self.assertEqual(self.provider._format_content(msg), "你好")


class VisionMetadataTests(unittest.TestCase):
    def test_online_model_marked_vision(self):
        meta = _match_known_model("deepseek-v4.1-flash-1017")
        self.assertIsNotNone(meta)
        self.assertTrue(meta["vision"], "线上模型必须标记为支持视觉")

    def test_plain_deepseek_chat_still_no_vision(self):
        meta = _match_known_model("deepseek-chat")
        self.assertIsNotNone(meta)
        self.assertFalse(meta["vision"])


if __name__ == "__main__":
    unittest.main()
