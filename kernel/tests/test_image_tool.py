"""出图工具：一句话 → 一张图，落盘 uploads，会话里渲染

现场情况：这台机器上没有图像模型凭据（火山 Ark 的 key 只开了 coding 模型，
seedream 一律 404 InvalidEndpointOrModel.NotFound），所以工具做成两级：
显式配置接口优先，没配置就走 pollinations 兜底（实测本机直连：512×512 约 1.9s、35KB）。

这里不联网：把 `_http_get` / `_http_post_json` 换掉，只验证
  1. 落盘路径、文件名、扩展名识别、返回的 markdown/URL
  2. 空 prompt 报错
  3. 配置接口优先、b64_json 与 url 两种返回都能吃
  4. 兜底 URL 带上了 size 与 prompt
"""

import asyncio
import base64
import os
import tempfile
import unittest
from pathlib import Path

from nova_kernel.tools import image_tool
from nova_kernel.tools.image_tool import GenerateImageTool, generate_image_bytes

JPEG = b"\xff\xd8\xff" + b"x" * 512
PNG = b"\x89PNG\r\n\x1a\n" + b"y" * 512


class _FakeResponse:
    def __init__(self, raw: bytes):
        self._raw = raw

    def read(self, n=None):
        return self._raw if n is None else self._raw[:n]

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class GenerateImageToolTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nova-img-")
        self._old_env = {k: os.environ.get(k) for k in
                         ("NOVA_DATA_DIR", "NOVA_IMAGE_API_URL", "NOVA_IMAGE_API_KEY", "NOVA_IMAGE_MODEL")}
        os.environ["NOVA_DATA_DIR"] = self.tmp
        for k in ("NOVA_IMAGE_API_URL", "NOVA_IMAGE_API_KEY", "NOVA_IMAGE_MODEL"):
            os.environ.pop(k, None)
        self.calls = []
        self._orig_get = image_tool._http_get
        self._orig_post = image_tool._http_post_json

    def tearDown(self):
        image_tool._http_get = self._orig_get
        image_tool._http_post_json = self._orig_post
        for k, v in self._old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_fallback_saves_file_and_returns_markdown(self):
        image_tool._http_get = lambda url, timeout=90: (self.calls.append(url) or JPEG)

        tool = GenerateImageTool()
        res = asyncio.run(tool.execute({"prompt": "一只橘猫", "size": "512x768"}, {}))

        self.assertFalse(res.is_error, res.content)
        self.assertIn("](/uploads/", res.content, "markdown 里要带可渲染的图片链接")
        self.assertIn("/uploads/", res.metadata["url"])
        self.assertTrue(res.metadata["path"].endswith(".jpg"), "JPEG 魔数要识别成 .jpg")
        saved = Path(res.metadata["path"])
        self.assertTrue(saved.exists(), "图片必须真的落盘")
        self.assertEqual(saved.parent, Path(self.tmp) / "uploads")
        self.assertEqual(saved.read_bytes(), JPEG)
        self.assertIn("pollinations", res.metadata["source"])
        self.assertIn("width=512&height=768", self.calls[0], "兜底 URL 要带尺寸")
        self.assertIn("%E4%B8%80%E5%8F%AA%E6%A9%98%E7%8C%AB", self.calls[0], "prompt 要 URL 编码")

    def test_empty_prompt_is_rejected_without_network(self):
        image_tool._http_get = lambda url, timeout=90: self.fail("不该发请求")
        res = asyncio.run(GenerateImageTool().execute({"prompt": "   "}, {}))
        self.assertTrue(res.is_error)
        self.assertIn("prompt", res.content)

    def test_configured_api_wins_and_supports_b64(self):
        os.environ["NOVA_IMAGE_API_URL"] = "https://img.example/v1/images/generations"
        os.environ["NOVA_IMAGE_API_KEY"] = "k"
        os.environ["NOVA_IMAGE_MODEL"] = "gpt-image-1"
        seen = {}

        def fake_post(url, payload, api_key, timeout=120):
            seen.update(url=url, payload=payload, key=api_key)
            return {"data": [{"b64_json": base64.b64encode(PNG).decode()}]}

        image_tool._http_post_json = fake_post
        image_tool._http_get = lambda url, timeout=90: self.fail("b64 分支不该再 GET")

        raw, source, _pub = generate_image_bytes("一个图标", "256x256")
        self.assertEqual(raw, PNG)
        self.assertIn("gpt-image-1", source)
        self.assertEqual(seen["url"], "https://img.example/v1/images/generations")
        self.assertEqual(seen["key"], "k")
        self.assertEqual(seen["payload"]["size"], "256x256")

    def test_configured_api_url_response_is_downloaded(self):
        os.environ["NOVA_IMAGE_API_URL"] = "https://img.example/v1/images/generations"
        os.environ["NOVA_IMAGE_API_KEY"] = "k"
        image_tool._http_post_json = lambda url, payload, api_key, timeout=120: {
            "data": [{"url": "https://cdn.example/a.png"}]}
        hits = []
        image_tool._http_get = lambda url, timeout=90: (hits.append(url) or PNG)

        raw, _s, _pub = generate_image_bytes("x", "1024x1024")
        self.assertEqual(raw, PNG)
        self.assertEqual(hits, ["https://cdn.example/a.png"])
        self.assertEqual(_pub, "https://cdn.example/a.png", "配置接口给的 URL 要作为公网链接返回")

    def test_bad_size_falls_back_to_default(self):
        seen = {}
        image_tool._http_get = lambda url, timeout=90: (seen.update(url=url) or JPEG)
        generate_image_bytes("x", "9999x9999")
        self.assertIn("width=1024&height=1024", seen["url"])


if __name__ == "__main__":
    unittest.main()
