"""SendFileTool — 把文件作为「附件气泡」发到对话里。

外壳（apps/shell）在渲染 tool_use 时识别到 `send_file`，就不再把它塞进右侧运行
面板，而是在正文里画一张聊天软件式的文件卡片（图标 / 文件名 / 大小 / 下载），
下载走 `/api/files/download?path=...`。

为什么是工具而不是让模型在正文里贴链接：
正文里贴 `[名字](/api/files/download?...)` 也能点，但（1）模型不一定会贴，
（2）贴出来的是一行蓝色文字，用户看不出这是个能拿到手的文件，甚至以为又是路径。
做成工具之后，「发文件」成了模型的一个明确动作，界面也有固定形态。

安全边界：只允许发工作区和数据目录内的文件，别的路径一律拒绝——不然这东西
等于给对话开了一个任意文件读取口子。
"""

from __future__ import annotations

import mimetypes
import os
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult


_MAX_BYTES = 512 * 1024 * 1024  # 512MB：再大就不是「聊天里发文件」该干的事了


def _human_size(n: int) -> str:
    units = ["B", "KB", "MB", "GB"]
    size = float(n)
    for u in units:
        if size < 1024 or u == units[-1]:
            return (f"{size:.0f} {u}" if u == "B" else f"{size:.1f} {u}")
        size /= 1024
    return f"{n} B"


class SendFileTool(Tool):
    """把一个已存在的文件推向对话界面，用户点一下就能下载。"""

    def name(self) -> str:
        return "send_file"

    def description(self) -> str:
        return (
            "把一个已存在的文件作为附件气泡推到对话里，用户点一下即可下载（像聊天软件发文件）。"
            "什么时候用：用户说『发给我』『我要下载』『把文件给我』『看不到文件』，"
            "或者你刚生成/改好的产物需要交付时。"
            "path 用工作区相对路径（如 pages/x.html）或绝对路径；caption 是随附件的一句话说明。"
            "inline=true 让浏览器直接预览（html/pdf/图片），默认 false 走下载。"
            "视频（mp4/webm/mov/ogv/m4v）不必传 inline：界面会直接渲染成带控制条的播放器，"
            "不存在『要刷新才出现』这回事，也不要在正文里另贴一遍路径让用户点。"
            "注意：只是提到某个文件路径时不要调用本工具。"
        )

    def needs_approval(self) -> bool:
        # 读自己的产物、发给用户看，不是破坏性操作
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "文件路径：工作区相对路径（pages/change-flow-static.html）或绝对路径",
                },
                "caption": {
                    "type": "string",
                    "description": "附在文件卡片下方的一句说明，可省略",
                },
                "inline": {
                    "type": "boolean",
                    "description": "true=浏览器内直接预览（html/pdf/图片/text），false=下载（默认）",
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

    # ---- 路径校验 ----------------------------------------------------
    @staticmethod
    def _roots(ctx: dict | None) -> list[str]:
        ws = str((ctx or {}).get("workspace") or os.getcwd())
        roots = [os.path.realpath(ws)]
        for extra in (
            os.environ.get("NOVA_DATA_DIR"),
            os.path.join(ws, "uploads"),
        ):
            if extra:
                roots.append(os.path.realpath(extra))
        return roots

    def _resolve(self, raw: str, ctx: dict | None) -> str | None:
        roots = self._roots(ctx)
        cand = raw if os.path.isabs(raw) else os.path.join(roots[0], raw)
        cand = os.path.realpath(cand)
        for root in roots:
            if cand == root or cand.startswith(root + os.sep):
                return cand
        return None

    async def execute(self, args: dict[str, Any], ctx: dict | None = None) -> ToolResult:
        raw = str((args or {}).get("path") or "").strip()
        if not raw:
            return ToolResult(content="✗ send_file 缺少 path", is_error=True)

        target = self._resolve(raw, ctx)
        if target is None:
            return ToolResult(
                content=f"✗ 拒绝发送工作区之外的文件：{raw}（只允许发工作区/数据目录内的文件）",
                is_error=True,
            )
        if not os.path.exists(target):
            return ToolResult(content=f"✗ 文件不存在：{raw}", is_error=True)
        if os.path.isdir(target):
            return ToolResult(content=f"✗ 这是目录不是文件：{raw}；需要先打包（zip）再发", is_error=True)

        size = os.path.getsize(target)
        if size > _MAX_BYTES:
            return ToolResult(
                content=f"✗ 文件过大（{_human_size(size)}），超过 512MB 上限：{raw}",
                is_error=True,
            )

        name = os.path.basename(target)
        mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
        caption = str((args or {}).get("caption") or "").strip()
        inline = bool((args or {}).get("inline"))

        # 相对路径优先（跨机器/重建实例后仍然有效），不在工作区里就退回绝对路径
        roots = self._roots(ctx)
        rel = None
        for root in roots:
            if target.startswith(root + os.sep):
                rel = os.path.relpath(target, root)
                break
        shown = rel or target

        head = "已在对话中发出文件卡片" if not caption else f"已发出文件卡片（{caption}）"
        return ToolResult(
            content=(
                f"{head}：{name}（{_human_size(size)}，{mime}）。\n"
                f"用户可以直接点卡片上的下载按钮拿到文件。不要再用文字重复文件内容或贴路径。"
            ),
            metadata={
                "attachment": {
                    "name": name,
                    "path": shown,
                    "size": size,
                    "mime": mime,
                    "caption": caption,
                    "inline": inline,
                }
            },
        )
