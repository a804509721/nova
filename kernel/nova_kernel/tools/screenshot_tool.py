"""ScreenshotTool — 截屏并立刻注入对话，让模型"看得见"。

为什么这个工具比多写 10 个 API 封装更值钱：
操作桌面 / ComfyUI / 任何本地应用，第一步永远是"先看现在长什么样"。
没有它，模型只能盲写坐标、盲点按钮；有它，"看 → 定位 → 动 → 再核对"
这个闭环才成立。截图默认落在 <workspace>/.nova/screenshots/（已被
.gitignore 忽略，也不会进"本次改动"卡片）。

采用和 view_image 相同的注入通道（context["append_image"]），所以视觉
能力直接复用，不需要新协议。
"""

from __future__ import annotations

import os
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.tools import _desktop
from nova_kernel.tools.path_guard import resolve_within_workspace


class ScreenshotTool(Tool):
    """Capture the screen (or a window / region) and show it to the model."""

    def name(self) -> str:
        return "screenshot"

    def description(self) -> str:
        return (
            "截屏并立刻让自己看到当前画面。**任何操作桌面/本地应用/ComfyUI 的任务，"
            "第一步都应该调它**：先看清楚现在是什么界面、按钮在哪、有没有报错弹窗，"
            "再决定点哪里。也可以只截某个窗口（window=标题子串）或一块区域（region=x,y,w,h）。"
            "动作做完后再截一次核对结果——截屏和上次一样就说明动作没生效。"
        )

    def needs_approval(self) -> bool:
        # 截屏是只读操作，不弹窗打断（对着私人助理的定位）
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "保存路径（相对工作区）。省略则存到 .nova/screenshots/ 下自动命名",
                },
                "window": {
                    "type": "string",
                    "description": "只截标题包含这段文字的窗口（Windows）。猜不到窗口名时先用 ui_action list_windows",
                },
                "region": {
                    "type": "string",
                    "description": "只截一块区域，格式 \"x,y,w,h\"（屏幕坐标）",
                },
                "inject": {
                    "type": "boolean",
                    "description": "是否把截图注入对话让自己看到，默认 true。只想存档时设 false",
                    "default": True,
                },
            },
            "required": [],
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
        ctx = context or {}
        workspace = ctx.get("workspace") or os.getcwd()

        # 1) 目标路径：显式给的走工作区边界校验，省略的用 .nova/ 下的自动名
        raw_path = str(args.get("path") or "").strip()
        if raw_path:
            try:
                target = resolve_within_workspace(raw_path, workspace)
            except ValueError as e:
                return ToolResult(content=str(e), is_error=True)
        else:
            target = _desktop.default_shot_path(workspace)

        # 2) 截哪块
        try:
            region = _desktop.parse_region(args.get("region"))
        except RuntimeError as e:
            return ToolResult(content=str(e), is_error=True)
        window = str(args.get("window") or "").strip() or None

        # 3) 拍
        try:
            _desktop.capture(target, region=region, window=window)
        except RuntimeError as e:
            return ToolResult(
                content=f"截屏失败：{e}", is_error=True,
                metadata={"no_retry": True},  # 环境不支持就是确定性失败，别重试三次
            )

        # 4) 校验产物是真的 PNG（而不是 0 字节或半个文件）
        try:
            width, height = _desktop.png_size(target)
        except RuntimeError as e:
            return ToolResult(content=f"截屏文件异常：{e}", is_error=True,
                              metadata={"no_retry": True})
        size_kb = os.path.getsize(target) / 1024.0
        where = "整屏" if not region and not window else (
            f"窗口「{window}」" if window else f"区域 {region}")

        # 5) 注入对话（和 view_image 走同一个通道）
        inject = args.get("inject", True) is not False
        note = ""
        if inject:
            append_image = ctx.get("append_image")
            if callable(append_image):
                try:
                    import base64
                    with open(target, "rb") as f:
                        b64 = base64.b64encode(f.read()).decode("ascii")
                    await append_image(target, f"data:image/png;base64,{b64}")
                    note = "已注入对话，可以直接看图。"
                except Exception as e:  # noqa: BLE001 - 注入失败不影响"拍到了"这个事实
                    note = f"图片注入失败（{e}），只能按路径引用。"
            else:
                note = "当前环境没有视觉通道，只能按路径引用。"

        return ToolResult(
            content=(
                f"已截屏（{where}）：{target}\n"
                f"尺寸 {width}x{height}，{size_kb:.0f}KB。{note}\n"
                "请先描述你看到的界面（有哪些控件、在哪、有没有报错），再决定下一步动作。"
            ),
            metadata={"path": target, "width": width, "height": height},
        )
