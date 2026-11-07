"""SSH 远程执行工具（paramiko）。

存在的原因：Windows 侧 ssh.exe 经常"装了一半"或被终端管控拦掉，agent 判定
"命令不存在"后只能原样重试。这里直接走 Python 库。

凭据处理是"工具内部的事"，不是对话回合：先查项目凭据钥匙串，没有再当场问
用户一次（带目标上下文），拿到后存进去，当次调用继续往下走。模型不需要知道
密码的存在，明文也不进对话记录 —— 它在工具执行的栈帧里就被用掉了。
"""

from __future__ import annotations

import asyncio
import logging
import os
from typing import Any

from nova_kernel.core.credential_store import get_store, ssh_target_key
from nova_kernel.core.interfaces import Tool, ToolResult

logger = logging.getLogger(__name__)

MAX_SSH_OUTPUT_CHARS = 60_000


def _credential_store(context: dict[str, Any] | None):
    """拿本次运行的凭据钥匙串：优先用 run 注入的实例，其次按 workspace 建。"""
    ctx = context or {}
    store = ctx.get("credentials")
    if store is not None:
        return store
    return get_store(ctx.get("workspace"))


class SSHTool(Tool):
    """Run a command on a remote server over SSH."""

    def name(self) -> str:
        return "ssh_exec"

    def description(self) -> str:
        return (
            "Execute a command on a remote server over SSH and return its "
            "output. Works even when no ssh.exe client is installed locally "
            "(uses a built-in Python SSH library).\n"
            "CREDENTIALS ARE HANDLED FOR YOU: just pass host/username/command. "
            "The tool first looks up the project credential store for this "
            "target; if nothing is stored it asks the user exactly once "
            "(password box), saves the answer for next time, and continues in "
            "the same call. Do NOT ask the user which auth method to use and do "
            "NOT ask for a password yourself — call this tool and let it ask. "
            "Only pass `password` as a <SECRET_n> placeholder if you already "
            "obtained one; pass `key_path` only when the user explicitly gave a "
            "private key path."
        )

    def needs_approval(self) -> bool:
        return True  # 出网 + 远程执行，走审批通道

    def approval_level(self) -> str:
        # 出网 + 在别人机器上执行命令：不能靠"参数里没有危险关键词"就当没事。
        # 首次询问时用户可点"永久允许"，之后这个工具不再打断。
        return "always"

    def parameters_schema(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "host": {"type": "string", "description": "Remote host or IP."},
                "username": {"type": "string", "description": "SSH username."},
                "command": {"type": "string", "description": "Command to run on the remote host."},
                "port": {"type": "integer", "description": "SSH port, default 22."},
                "password": {
                    "type": "string",
                    "description": (
                        "Usually leave empty — the credential store supplies it. "
                        "Only pass a <SECRET_n> placeholder if you already have one."
                    ),
                },
                "key_path": {"type": "string", "description": "Path to a private key file (optional)."},
                "timeout": {"type": "integer", "description": "Seconds to wait for the command, default 30."},
            },
            "required": ["host", "username", "command"],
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
        host = str(args.get("host") or "").strip()
        username = str(args.get("username") or "").strip()
        command = str(args.get("command") or "").strip()
        if not host or not username or not command:
            return ToolResult(content="host / username / command 都不能为空", is_error=True)
        port = int(args.get("port") or 22)
        timeout = min(int(args.get("timeout") or 30), 300)
        password = str(args.get("password") or "")
        key_path = str(args.get("key_path") or "").strip()

        # 占位符 → 真值（与 terminal 同一约定）
        from nova_kernel.tools.shell_tool import _substitute_secrets

        password = _substitute_secrets(password, context)
        if "<SECRET_" in password:
            return ToolResult(
                content=(
                    "password 是未替换的占位符——这个占位符不在本次运行的凭据表里。"
                    "直接不传 password 重试：工具会自己从凭据库取，或当场向用户要一次。"
                ),
                is_error=True,
            )

        # ── 凭据：钥匙串 → 当场问一次 ──────────────────────────────────
        # 关键点：取凭据发生在这次工具调用内部，模型既不用先问人、也不用重试。
        # 以前"模型不带密码 → 认证失败 → 问人 → 再调一次"要 3 个来回，现在 1 个。
        target = ssh_target_key(username, host, port)
        store = _credential_store(context)
        failures = (context or {}).get("credential_failures")
        cred_source = ""  # "arg" | "store" | "asked"

        if not password and not key_path:
            # 本次运行里这个目标已经失败过 → 不再问，直接给结论。
            # 否则模型会"我换个密码再试一次"，用户在一分钟里被要三次口令。
            if isinstance(failures, set) and target in failures:
                return ToolResult(
                    content=(
                        f"{target} 在本次运行里已经因为凭据被拒失败过。不要再重试同样的登录——"
                        "把情况告诉用户：要么账号/密码不对，要么这台机器只允许密钥登录。"
                        "如果用户明确提供了新的凭据或私钥路径，再试一次。"
                    ),
                    is_error=True,
                    metadata={"no_retry": True},
                )
            if store is not None:
                cached = store.get(target)
                if cached:
                    password = cached["value"]
                    cred_source = "store"
            if not password:
                requester = (context or {}).get("request_credential")
                if callable(requester):
                    got = await requester(
                        target,
                        hint=f"以 {username} 登录 {host}:{port}",
                        kind="password",
                    )
                    if got and got.get("value"):
                        password = str(got["value"])
                        cred_source = "asked"
                        if store is not None:
                            store.put(target, "password", password, label=f"{username}@{host}")
                if not password:
                    if isinstance(failures, set):
                        failures.add(target)
                    return ToolResult(
                        content=(
                            f"连 {host}:{port} 需要登录凭据，但用户没有提供（跳过了）。"
                            "不要重复尝试：直接告诉用户这个目标需要凭据才能连，"
                            "并说明可以选择提供私钥路径（key_path）或确认是否允许密码登录。"
                        ),
                        is_error=True,
                        metadata={"no_retry": True},
                    )

        try:
            out = await asyncio.wait_for(
                asyncio.to_thread(self._sync_exec, host, port, username, command, password, key_path),
                timeout=timeout + 20,
            )
        except Exception as e:
            msg = str(e)
            if "Authentication" in msg:
                msg += "（认证失败：用户名或密码错误）"
                self._drop_credential(store, target, cred_source)
                return ToolResult(
                    content=f"SSH 失败：{msg}", is_error=True, metadata={"no_retry": True}
                )
            return ToolResult(content=f"SSH 失败：{msg}", is_error=True)

        if out.startswith("__AUTH_FAILED__"):
            # 错的凭据留在库里等于"永远连不上且不再问人"，必须当场作废
            dropped = self._drop_credential(store, target, cred_source)
            if isinstance(failures, set):
                failures.add(target)
            tail = (
                "已作废缓存的那条凭据，下次连这个目标会重新向用户确认；本次运行内不再重复询问。"
                if dropped else
                "不要再重复尝试同一组凭据——请确认用户名/密码，或改用私钥登录（key_path）。"
            )
            return ToolResult(
                content=f"SSH 认证失败：{username}@{host}:{port} 拒绝了这组凭据。{tail}",
                is_error=True,
                metadata={"no_retry": True},
            )
        if out.startswith("__CONNECT_FAILED__"):
            return ToolResult(content=f"SSH 连接失败：{out[len('__CONNECT_FAILED__'):]}（检查 IP/端口/网络可达性）", is_error=True)
        return ToolResult(content=out[:MAX_SSH_OUTPUT_CHARS])

    @staticmethod
    def _drop_credential(store, target: str, source: str) -> bool:
        """认证失败时作废钥匙串里的这条凭据（只对来自库/刚问到的生效）。"""
        if store is None or source not in ("store", "asked"):
            return False
        try:
            return store.invalidate(target)
        except Exception:
            logger.debug("invalidate credential failed", exc_info=True)
            return False


    def _sync_exec(self, host: str, port: int, username: str,
                   command: str, password: str, key_path: str) -> str:
        import paramiko

        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        pkey = None
        if key_path and os.path.isfile(key_path):
            try:
                pkey = paramiko.RSAKey.from_private_key_file(key_path)
            except Exception:
                pkey = paramiko.Ed25519Key.from_private_key_file(key_path) if key_path.endswith("ed25519") else None
        try:
            client.connect(
                hostname=host, port=port, username=username,
                password=password or None, pkey=pkey,
                timeout=15, allow_agent=False, look_for_keys=False,
            )
        except paramiko.AuthenticationException:
            return "__AUTH_FAILED__"
        except Exception as e:
            return f"__CONNECT_FAILED__{e}"
        try:
            stdin, stdout, stderr = client.exec_command(command, timeout=30)
            out = stdout.read().decode("utf-8", "replace")
            err = stderr.read().decode("utf-8", "replace")
            code = stdout.channel.recv_exit_status()
            parts = []
            if out.strip():
                parts.append(out.rstrip())
            if err.strip():
                parts.append("[stderr]\n" + err.rstrip())
            parts.append(f"[exit {code}]")
            return "\n".join(parts)
        finally:
            client.close()
