"""出图工具：把一句话变成一张图，落盘到 uploads，会话里直接渲染。

为什么要有它：hermes / openclaw 都能出图，我们只能看图（view_image）。
现在这台机器上**没有**可用的图像模型凭据（实测火山 Ark 的 key 只开了 coding 模型，
seedream 系列一律 404 InvalidEndpointOrModel），所以做成可插拔的两级：

  1. 显式配置（有就用）：NOVA_IMAGE_API_URL / NOVA_IMAGE_API_KEY / NOVA_IMAGE_MODEL
     —— OpenAI 兼容的 POST {url} {"model","prompt","size"} 返回 {data:[{url|b64_json}]}
  2. 兜底（无凭据也能出图）：image.pollinations.ai 的 GET 接口，实测本机可直连，
     512×512 约 1.9s、35KB JPEG。

落盘位置：$NOVA_DATA_DIR/uploads（前端把它当静态目录 /uploads/ 渲染），
没有 NOVA_DATA_DIR 就落到工作区 uploads/。返回 markdown 图片，模型直接贴进回答即可。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult

logger = logging.getLogger(__name__)

MAX_BYTES = 12 * 1024 * 1024
DEFAULT_SIZE = "1024x1024"


def _uploads_dir() -> Path:
    data_dir = os.environ.get("NOVA_DATA_DIR") or ""
    base = Path(data_dir) if data_dir else Path.cwd()
    out = base / "uploads"
    out.mkdir(parents=True, exist_ok=True)
    return out


def _parse_size(size: str) -> tuple[int, int]:
    try:
        w, h = str(size).lower().replace("*", "x").split("x")
        w, h = int(w), int(h)
        if 64 <= w <= 2048 and 64 <= h <= 2048:
            return w, h
    except Exception:
        pass
    return 1024, 1024


def _sniff_ext(raw: bytes) -> str:
    if raw[:3] == b"\xff\xd8\xff":
        return "jpg"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp"
    return "png"


def _http_get(url: str, timeout: float = 90) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "nova-image/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise RuntimeError("图片超过 12MB，已中止")
    return raw


def _http_post_json(url: str, payload: dict, api_key: str, timeout: float = 120) -> dict:
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + api_key,
    }, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read(4 * 1024 * 1024).decode("utf-8", "replace"))


def generate_image_bytes(prompt: str, size: str = DEFAULT_SIZE) -> tuple[bytes, str, str]:
    """返回 (图片二进制, 来源说明, 公网直链或空串)。先走配置的接口，没有就兜底。

    第三个返回值是给微信这类"只能发文字"的通道用的：图片本身推不过去，
    但公网直链能当文本发，用户点开就能看。
    """
    prompt = (prompt or "").strip()
    if not prompt:
        raise ValueError("prompt 不能为空")
    w, h = _parse_size(size)

    api_url = (os.environ.get("NOVA_IMAGE_API_URL") or "").strip()
    api_key = (os.environ.get("NOVA_IMAGE_API_KEY") or "").strip()
    if api_url and api_key:
        model = (os.environ.get("NOVA_IMAGE_MODEL") or "gpt-image-1").strip()
        data = _http_post_json(api_url, {
            "model": model, "prompt": prompt, "size": f"{w}x{h}", "n": 1,
        }, api_key)
        item = ((data or {}).get("data") or [{}])[0]
        if item.get("b64_json"):
            return base64.b64decode(item["b64_json"]), f"{model}（配置接口）", ""
        if item.get("url"):
            return _http_get(item["url"]), f"{model}（配置接口）", str(item["url"])
        raise RuntimeError("图像接口没有返回 url/b64_json")

    # 兜底：pollinations（无凭据，实测本机直连可用）
    q = urllib.parse.quote(prompt)
    url = (f"https://image.pollinations.ai/prompt/{q}"
           f"?width={w}&height={h}&nologo=true&seed={int(time.time()) % 100000}")
    return _http_get(url), "pollinations（兜底，无需 key）", url


class GenerateImageTool(Tool):
    """Text → image, saved under uploads/ and rendered inline."""

    def name(self) -> str:
        return "generate_image"

    def description(self) -> str:
        return (
            "Generate an image from a text prompt and save it into uploads/. "
            "Use when the user asks you to draw/make a picture, poster, icon, "
            "illustration or mockup. Returns markdown you can paste into the reply "
            "so the image shows up inline. size: WxH, default 1024x1024."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "What to draw (Chinese or English)"},
                "size": {"type": "string", "description": "WxH, e.g. 1024x1024 / 512x768"},
            },
            "required": ["prompt"],
        }

    def to_openai_schema(self) -> dict:
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": self.parameters_schema(),
            },
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        prompt = str(args.get("prompt") or "").strip()
        size = str(args.get("size") or DEFAULT_SIZE).strip()
        if not prompt:
            return ToolResult(content="需要 prompt（要画什么）", is_error=True)
        try:
            raw, source, public_url = await asyncio.to_thread(generate_image_bytes, prompt, size)
        except Exception as e:  # 网络/鉴权/配额：给人话，不甩堆栈
            logger.warning("出图失败：%s", e)
            return ToolResult(content=f"出图失败：{e}", is_error=True)

        digest = hashlib.sha1(raw).hexdigest()[:8]
        ext = _sniff_ext(raw)
        name = f"img-{int(time.time())}-{digest}.{ext}"
        path = _uploads_dir() / name
        path.write_bytes(raw)

        # 前端把 /uploads/ 当静态目录，绝对路径给模型自己核对用
        md = f"![{prompt[:60]}](/uploads/{name})"
        kb = len(raw) / 1024
        size_txt = f"{kb:.1f}KB" if kb >= 0.1 else f"{len(raw)}B"
        # 公网直链单独一行：微信通道只能发文字，靠它让用户点开看
        link_line = f"\n公网链接：{public_url}" if public_url else ""
        return ToolResult(
            content=(f"{md}{link_line}\n\n已保存：{path}（{size_txt}，来源：{source}）"),
            metadata={"path": str(path), "url": f"/uploads/{name}", "source": source, "publicUrl": public_url},
        )
