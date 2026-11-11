"""RememberTool — 把关于用户的长期事实写进 USER.md。

和 `memory_manager`（会话内记忆，随会话消失）的区别：这一条**跨会话**、
跨执行器、人也能直接编辑（就是个 markdown 文件）。

边界刻意划得很窄：
- 只追加，不能改写已有条目——模型可以"记住"，不能"重新定义用户"；
- 重复内容不重复记录（归一化比较）；
- 超过上限从最旧的开始丢，保留最近的偏好；
- 不碰 SOUL.md：人设与底线由人写，模型改自己是越权。
"""

from __future__ import annotations

import os
from typing import Any

from nova_kernel.core.identity import append_fact
from nova_kernel.core.interfaces import Tool, ToolResult


class RememberTool(Tool):
    """Append a durable fact about the user to USER.md."""

    def name(self) -> str:
        return "remember"

    def description(self) -> str:
        return (
            "记住一条关于用户的长期事实（偏好、习惯、称呼、硬性约束、常用路径）。"
            "写进 USER.md，之后**每一轮对话都会自动带上**，不需要用户再重复。"
            "只追加不能改写；重复内容不会重复记录；超过 8KB 从最旧的条目开始丢。"
            "适合：『以后回答都用中文』『提交信息用中文』『别动 vendor/』。"
            "不适合：一次性任务细节（那些用 update_plan / 直接做）。"
        )

    def needs_approval(self) -> bool:
        # 追加一条自己的笔记，不需要打断用户
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "要说的事实，一句话。例如：提交信息一律用中文"},
                "scope": {
                    "type": "string",
                    "enum": ["workspace", "global"],
                    "description": "workspace=只在这个项目生效（默认），global=全局所有项目",
                },
            },
            "required": ["text"],
        }

    def to_openai_schema(self) -> dict:
        return {"type": "function", "function": {
            "name": self.name(), "description": self.description(),
            "parameters": self.parameters_schema(),
        }}

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        text = str(args.get("text") or "").strip()
        if not text:
            return ToolResult(content="text 不能为空", is_error=True,
                              metadata={"no_retry": True})
        scope = str(args.get("scope") or "workspace").strip()
        if scope not in ("workspace", "global"):
            return ToolResult(content="scope 只能是 workspace 或 global", is_error=True,
                              metadata={"no_retry": True})

        workspace = (context or {}).get("workspace") or os.getcwd()
        try:
            r = append_fact(text, workspace=workspace, scope=scope)
        except (ValueError, OSError) as e:
            return ToolResult(content=f"记住失败：{e}", is_error=True,
                              metadata={"no_retry": True})

        if r.get("duplicate"):
            return ToolResult(content=f"这条已经记过了（{r['path']}），没有重复写入。",
                              metadata=r)
        return ToolResult(
            content=f"已记住：{text}\n写入 {r['path']}（当前 {r['bytes']} 字节）。"
                    "之后每轮对话都会自动带上这条。",
            metadata=r,
        )
