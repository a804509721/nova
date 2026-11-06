"""SSH 远程执行工具（paramiko）。

存在的原因：Windows 侧 ssh.exe 经常"装了一半"或被终端管控拦掉，agent 判定
"命令不存在"后只能原样重试。这里直接走 Python 库，密码支持 <SECRET_n>
占位符（ask_user secret=true 的产物），明文只出现在执行那一瞬间的内存里，
不进对话、不进日志。
"""

from __future__ import annotations

import asyncio
import logging
import os
from typing import Any

from nova_kernel.core.interfaces import Tool, ToolResult

logger = logging.getLogger(__name__)

MAX_SSH_OUTPUT_CHARS = 60_000


class SSHTool(Tool):
    """Run a command on a remote server over SSH."""

    def name(self) -> str:
        return "ssh_exec"

    def description(self) -> str:
        return (
            "Execute a command on a remote server over SSH and return its "
            "output. Works even when no ssh.exe client is installed locally "
            "(uses a built-in Python SSH library). password accepts a "
            "<SECRET_n> placeholder obtained via ask_user(secret=true) — "
            "never ask the user to paste secrets in plain chat; if the user "
            "gives no credentials, ask with secret=true. Prefer key_path "
            "when the user provides one."
        )

    def needs_approval(self) -> bool:
        return True  # 出网 + 远程执行，走审批通道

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
                    "description": "Password or <SECRET_n> placeholder. Optional if key_path is given.",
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
                    "password 是未替换的占位符——先用 ask_user(secret=true) 向用户索取密码，"
                    "再用返回的占位符填到这里。"
                ),
                is_error=True,
            )

        try:
            out = await asyncio.wait_for(
                asyncio.to_thread(self._sync_exec, host, port, username, command, password, key_path),
                timeout=timeout + 20,
            )
        except Exception as e:
            msg = str(e)
            if "Authentication" in msg:
                msg += "（认证失败：用户名或密码错误；密码类凭据要用 ask_user(secret=true) 取占位符）"
            return ToolResult(content=f"SSH 失败：{msg}", is_error=True)

        if out.startswith("__AUTH_FAILED__"):
            return ToolResult(content="SSH 认证失败：用户名或密码错误。", is_error=True)
        if out.startswith("__CONNECT_FAILED__"):
            return ToolResult(content=f"SSH 连接失败：{out[len('__CONNECT_FAILED__'):]}（检查 IP/端口/网络可达性）", is_error=True)
        return ToolResult(content=out[:MAX_SSH_OUTPUT_CHARS])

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
