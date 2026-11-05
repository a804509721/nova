"""ViewImageTool — load a local image into the conversation for the model to see.

对标 Codex view_image: reads an image file, base64-encodes it and appends it
to the message history as a multimodal user message, so vision-capable
models can actually look at screenshots / UI mockups / diagrams on disk.
"""

from __future__ import annotations

import base64
import os
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.tools.path_guard import resolve_within_workspace

_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
}
_MAX_BYTES = 10 * 1024 * 1024  # 10MB — most vision APIs reject beyond this


class ViewImageTool(Tool):
    """Load a local image file into the conversation so the model can see it."""

    def name(self) -> str:
        return "view_image"

    def description(self) -> str:
        return (
            "Load a local image file (screenshot, UI mockup, diagram, photo) into "
            "the conversation so you can visually inspect it. Use when the user "
            "refers to an image on disk, when debugging visual output, or when a "
            "task depends on how something looks. Only PNG/JPEG/GIF/WebP/BMP; "
            "max 10MB. The image is appended to the conversation — describe what "
            "you see in your reply."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Image file path (relative to workspace, or absolute)",
                },
            },
            "required": ["path"],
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
        raw = str(args.get("path") or "").strip()
        if not raw:
            return ToolResult(content="path 不能为空", is_error=True)

        try:
            path = resolve_within_workspace(raw, (context or {}).get("workspace"))
        except ValueError as e:
            return ToolResult(content=str(e), is_error=True)

        if not os.path.isfile(path):
            return ToolResult(content=f"文件不存在：{path}", is_error=True)

        ext = os.path.splitext(path)[1].lower()
        mime = _MIME.get(ext)
        if not mime:
            return ToolResult(
                content=f"不支持的图片格式 {ext}。支持：{', '.join(sorted(_MIME))}",
                is_error=True,
            )

        try:
            size = os.path.getsize(path)
            if size > _MAX_BYTES:
                return ToolResult(
                    content=f"图片太大（{size / 1048576:.1f}MB > 10MB）。请压缩或裁剪后再试。",
                    is_error=True,
                )
            with open(path, "rb") as f:
                b64 = base64.b64encode(f.read()).decode("ascii")
        except OSError as e:
            return ToolResult(content=f"读取失败：{e}", is_error=True)

        append_image = (context or {}).get("append_image")
        if not callable(append_image):
            return ToolResult(
                content="当前环境不支持图片注入（无视觉通道）。请改用文本描述图片内容。",
                is_error=True,
            )

        try:
            await append_image(path, f"data:{mime};base64,{b64}")
        except Exception as e:
            return ToolResult(content=f"图片注入失败：{e}", is_error=True)

        return ToolResult(
            content=f"已加载图片 {path}（{size / 1024:.0f}KB, {mime}）到对话中。请直接描述你在图中看到的内容。"
        )
