"""ForgetTool — 撤销记错的 USER.md 条目。

`remember` 是只追加的，这是它的另一半：记错了得有路可退。

为什么值得单独一个工具而不是给 remember 加参数：追加和删除的风险方向相反。
追加错了只是多一行噪音；删错了会丢掉用户明确要求过的东西。分开两个工具，
让模型每次删之前都得显式决定一次。

实现上宁可失败也不猜（见 `identity.remove_fact`）：匹配到多条就返回候选，
让人/模型把话说具体再来一次，不做模糊删除。
"""

from __future__ import annotations

import os
from typing import Any

from nova_kernel.core.identity import remove_fact
from nova_kernel.core.interfaces import Tool, ToolResult


class ForgetTool(Tool):
    """删掉 USER.md 里一条记错的事实。"""

    def name(self) -> str:
        return "forget"

    def description(self) -> str:
        return (
            "撤销一条记错或过期的用户长期记忆（写进 USER.md 的那些）。"
            "text 传能唯一定位那条事实的关键词即可，不需要一字不差。"
            "匹配到多条时不会删，会把候选列出来让你重试——所以删之前可以先看得更清楚。"
            "什么时候用：用户说『这条记错了』『不用再提了』『那个已经改掉了』。"
        )

    def needs_approval(self) -> bool:
        # 删的是用户自己的记忆文件，但属于"纠正错误"，不打断流程
        return False

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "description": "能定位到那条事实的关键词或原句片段，例如：用 IntelliJ",
                },
                "scope": {
                    "type": "string",
                    "enum": ["workspace", "global"],
                    "description": "workspace=项目内的 USER.md（默认），global=全局那份",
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
            r = remove_fact(text, workspace=workspace, scope=scope)
        except (ValueError, OSError) as e:
            return ToolResult(content=f"撤销失败：{e}", is_error=True,
                              metadata={"no_retry": True})

        reason = r.get("reason")
        if reason == "not_found":
            return ToolResult(
                content=f"没找到含『{text}』的记忆条目，什么都没删（{r.get('path')}）。",
                metadata=r,
            )
        if reason == "ambiguous":
            cands = "\n".join(f"- {c}" for c in r.get("candidates", []))
            return ToolResult(
                content=f"『{text}』匹配到多条，为避免误删没有动手。请指定是哪一条：\n{cands}",
                is_error=True,
                metadata={**r, "no_retry": True},
            )
        return ToolResult(
            content=f"已撤销：{r.get('removed')}\n{r.get('path')} 现在 {r.get('bytes')} 字节。",
            metadata=r,
        )