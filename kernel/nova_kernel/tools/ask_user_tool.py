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
            "Ask the user a question and block until they answer. "
            "LAST RESORT, not the default — most ambiguity must be resolved by "
            "picking the most conservative reasonable reading, doing the work, and "
            "stating the assumption in one line afterwards; the user can correct it "
            "in one sentence, which costs them far less than being stopped before "
            "anything exists. "
            "Ask only when: (a) you need a secret only the user has (password/key/"
            "token — use secret=true), (b) the next step is irreversible and "
            "expensive (deleting data, rewriting history, deploying to production, "
            "pushing to a remote), or (c) two approaches differ so much in cost or "
            "outcome that guessing wrong wastes real work. "
            "Never ask to confirm that you understood the task, to ask permission to "
            "continue, or to ask whether to commit/finish work you already did — "
            "finish it, then report what changed. At most one question per turn; if "
            "the answer would not change what you do next, do not ask. Provide short "
            "options when the answer is a choice. "
            "For passwords/keys/tokens set secret=true — the answer arrives "
            "masked as a <SECRET_n> placeholder that the system substitutes "
            "automatically at execution time; the plaintext never enters the "
            "conversation or logs, so prefer it over asking in plain text."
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
                "secret": {
                    "type": "boolean",
                    "description": (
                        "True = the answer is a secret (password/key/token). "
                        "The UI shows a password box and you receive a "
                        "<SECRET_n> placeholder instead of the plaintext."
                    ),
                    "default": False,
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

    _CREDENTIAL_HINTS = ("密码", "口令", "凭据", "password", "passphrase", "token", "api key", "secret")

    @classmethod
    def _looks_like_credential(cls, question: str, options: list[str] | None = None) -> bool:
        """问题本身像不像在要凭据（模型忘了传 secret=true 时的兜底）。

        两个坑都要避开：
        1. 原来只扫 question，不看 options —— "用哪种认证方式？密码/私钥" 这种
           问题里带"密码"二字，就被判成要凭据。
        2. 带 options 的问题永远是选择题，答案是选项之一，不可能是口令。
           选择题被渲染成密码框，选项直接消失，用户根本没法点。
        所以：只要有选项，一律不算凭据提问。
        """
        if options:
            return False
        q = str(question or "").lower()
        return any(h in q for h in cls._CREDENTIAL_HINTS)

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
            # 模型有时会忘了传 secret=true。问题本身在问凭据的话强制走密码框，
            # 否则明文回答会直接进对话记录。带选项的问题不在此列。
            secret = bool(args.get("secret")) or self._looks_like_credential(question, options)
            answer = await ask(question, options, secret=secret)
        except TypeError:
            # 旧回调不认识 secret 参数
            try:
                answer = await ask(question, options)
            except Exception as e:
                return ToolResult(content=f"提问通道异常：{e}", is_error=True)
            secret = False
        except Exception as e:  # transport failure — degrade gracefully
            return ToolResult(content=f"提问通道异常：{e}", is_error=True)

        if answer is None or str(answer).strip() == "":
            return ToolResult(content="（用户没有回答，可能是超时或跳过。请基于现有信息继续，或结束本轮等待用户发言。）")

        if secret:
            # 明文只存进本 run 的 secrets 表（内存），模型拿到占位符。
            # 落盘的一切（checkpoint/对话记录/日志）只有占位符。
            secrets = (context or {}).get("secrets")
            if secrets is None:
                return ToolResult(content="当前运行环境不支持保存凭据，请改用密钥文件。", is_error=True)
            key = f"<SECRET_{len(secrets) + 1}>"
            secrets[key] = str(answer)
            # 落进项目钥匙串（密文落盘）：占位符只在本次 run 的内存里有效，
            # 下一轮就变回字面量 <SECRET_n> —— 2026-11-18 现场就是这么翻车的
            # （同一个令牌第一次能用、第二次变成字符串本身）。存进钥匙串后，
            # 下一轮 build agent 会把它们重新加载回 secrets，占位符继续可用。
            store = (context or {}).get("credentials")
            if store is not None:
                try:
                    store.put(f"placeholder:{key}", "secret", str(answer), label="ask_user")
                except Exception:
                    pass  # 加密不可用就照旧只在本次 run 内有效，不阻断提问
            return ToolResult(
                content=(
                    f"用户已提交凭据（已安全保存为 {key}）。之后在工具参数或命令里需要"
                    f"该凭据的位置直接写 {key}，系统执行时会自动替换成真值。"
                    f"不要询问凭据内容，也不要把 {key} 出现在给你的回复正文里。"
                )
            )
        return ToolResult(content=f"用户回答：{answer}")
