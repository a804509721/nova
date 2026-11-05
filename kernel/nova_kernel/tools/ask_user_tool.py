"""Ask the user a question mid-run and wait for the answer.

The blocking interaction primitive: lets the model pause, ask the user
( clarifying question / choice among options / missing info ), and get the
answer back as tool output. Transport is the ACP server→client RPC
`chat/userInputRequest`; the callback is injected per-run by acp_server.
"""

from __future__ import annotations

from typing import Any

from nova_kernel.core.interfaces import ToolResult
from nova_kernel.core.interfaces import Tool


class AskUserTool(Tool):
    """ Blocking interaction: ask the user a question and wait for the answer."""

    def name(self) -> str:
        return "ask_user"

    def description(self) -> str:
        return (
            "Ask the user a question and block until they answer. Use this when "
            "you need information only the user has: a choice between approaches, "
            "a missing parameter, confirmation of an ambiguous requirement, or "
            "anything you cannot decide yourself. Provide short options when the "
            "answer is a choice; leave options empty for free-text questions. "
            "Do NOT use this for credentials/secrets — direct the user to a "
            "key file or their own terminal instead."
        )

    def needs_approval(self) -> bool:
        return False  # asking IS the user interaction; nothing to approve

    def parameters_schema(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "question": {
                    "type": "string",
                    "description": "The question to ask. Be specific and self-contained.",
                },
                "options": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": (
                        "Optional list of 2-4 short candidate answers. "
                        "User can still type a custom answer."
                    ),
                },
            },
            "required": ["question"],
        }

    def to_openai_schema(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": self.parameters_schema(),
            },
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        question = str(args.get("question") or "").strip()
        if not question:
            return ToolResult(content="question 不能为空", is_error=True)
        options = [str(o) for o in (args.get("options") or []) if str(o).strip()][:4]

        ask = (context or {}).get("ask_user")
        if not callable(ask):
            return ToolResult(
                content="当前运行环境不支持向用户提问（无交互通道）。请改为在回复中直接列出你的问题，结束本轮等待用户回答。",
                is_error=True,
            )

        try:
            answer = await ask(question, options)
        except Exception as e:  # transport failure — degrade gracefully
            return ToolResult(content=f"提问通道异常：{e}", is_error=True)

        if answer is None or str(answer).strip() == "":
            return ToolResult(content="（用户没有回答，可能是超时或跳过。请基于现有信息继续，或结束本轮等待用户发言。）")
        return ToolResult(content=f"用户回答：{answer}")
