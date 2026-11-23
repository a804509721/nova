"""Shell execution tool with background process management.

Features:
  - Foreground and background command execution
  - Background process management (list/poll/kill/log)
  - PTY support for interactive CLI tools
  - Working directory management
  - Timeout and output truncation
  - Dangerous command detection and approval mechanism
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import signal
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

from nova_kernel.core.interfaces import Tool, ToolResult
from nova_kernel.core import sandbox
import shutil

import re as _re

_SECRET_RE = _re.compile(r"<SECRET_[A-Za-z0-9_]+>")


def _substitute_secrets(text: str, context: dict | None) -> str:
    """把命令里的 <SECRET_n> 占位符换成真值（只发生在执行那一瞬间）。

    落盘的参数/日志/对话记录里是占位符；这里替换后的命令字符串仅存在于
    子进程启动参数的内存中，不会写日志。找不到对应凭据则保留占位符——
    让错误暴露出来而不是悄悄执行空值。
    """
    if "<SECRET_" not in text:
        return text
    secrets = (context or {}).get("secrets") or {}
    if not secrets:
        return text
    return _SECRET_RE.sub(
        lambda m: secrets.get(m.group(0), m.group(0)), text
    )


_WINDOWS_SHELL_CACHE: list = []

# Windows 上"装了但不在 PATH 里"的命令行工具。典型例子：系统只装了半个
# OpenSSH（有 ssh-keygen 没有 ssh.exe），真正的 ssh/scp 在 Git 自带的
# usr\bin 里；而 shell 用 -NoProfile 启动，用户 profile 里加的 PATH 也不生效。
# 结果 agent 判定"命令不存在"，把同一行重跑三遍再挂死——明明本机就能做。
_WINDOWS_PATH_EXTRA = [
    r"C:\Program Files\Git\usr\bin",
    r"C:\Program Files\Git\bin",
    r"C:\Program Files\Git\mingw64\bin",
    r"C:\Program Files\OpenSSH",
    os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), r"System32\OpenSSH"),
    os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Programs\Git\usr\bin"),
]


def _augment_windows_path(env: dict) -> None:
    """把常见工具目录补到子进程 PATH 前面（只补真实存在的目录）。"""
    if os.name != "nt":
        return
    key = next((k for k in env if k.upper() == "PATH"), "PATH")
    cur = env.get(key, "") or ""
    parts = [p for p in cur.split(os.pathsep) if p]
    seen = {p.rstrip("\\/").lower() for p in parts}
    extra = [
        p for p in _WINDOWS_PATH_EXTRA
        if p and os.path.isdir(p) and p.rstrip("\\/").lower() not in seen
    ]
    if extra:
        env[key] = os.pathsep.join(extra + parts)


def _kill_tree(pid: int) -> None:
    """杀整个进程树。Windows 的 kill() 只杀 shell 父进程，ssh/ping 等子进程
    继续持有 stdout 管道，communicate() 会永久阻塞（实测复现）——超时孤儿
    和「15 分钟无输出」挂死的主要来源。POSIX 靠 setsid 进程组整组杀。"""
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                capture_output=True, timeout=10,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
    else:
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except (ProcessLookupError, OSError):
            pass


def _windows_shell():
    """Windows: prefer pwsh v7, fall back to built-in PS; None = COMSPEC cmd."""
    if _WINDOWS_SHELL_CACHE:
        return _WINDOWS_SHELL_CACHE[0]
    candidates = [
        shutil.which("pwsh.exe"),
        shutil.which("powershell.exe"),
        r"C:\Program Files\PowerShell\7\pwsh.exe",
        os.path.join(os.environ.get("SystemRoot", r"C:\Windows"),
                     r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    ]
    found = next((c for c in candidates if c and os.path.isfile(c)), None)
    _WINDOWS_SHELL_CACHE.append(found)
    return found

def _build_shell_argv(command: str):
    """Returns (argv_list|None, shell_name|None). Windows uses PS argv; POSIX / no-PS uses shell=True."""
    if os.name != "nt":
        return None, None
    sh = _windows_shell()
    if not sh:
        return None, "cmd"
    return [sh, "-NoProfile", "-NonInteractive", "-Command", command], os.path.basename(sh)

from nova_kernel.tools.approval import (
    SafetyLevel,
    detect_dangerous_command,
    is_approved,
    approve_session,
    approve_permanent,
)

logger = logging.getLogger(__name__)


# =========================================================================
# Constants
# =========================================================================

MAX_OUTPUT_CHARS = 200_000         # 200KB rolling output buffer
FINISHED_TTL_SECONDS = 1800       # Keep finished processes for 30 minutes
MAX_PROCESSES = 64                # Max concurrent tracked processes
FOREGROUND_MAX_TIMEOUT = 600      # Max foreground timeout in seconds
FOREGROUND_DEFAULT_TIMEOUT = 120  # Default foreground timeout
PROCESS_WAIT_MAX_TIMEOUT = 120    # process wait 上限：模型传 900 曾让工具静默阻塞 15 分钟直到看门狗杀 run


# =========================================================================
# Process Session
# =========================================================================

@dataclass
class ProcessSession:
    """A tracked background process."""
    id: str
    command: str
    pid: Optional[int] = None
    process: Optional[subprocess.Popen] = None
    cwd: str = "."
    started_at: float = field(default_factory=time.time)
    exited: bool = False
    exit_code: Optional[int] = None
    output: str = ""
    output_lines: list[str] = field(default_factory=list)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def append_output(self, text: str) -> None:
        with self._lock:
            self.output_lines.append(text)
            self.output = ''.join(self.output_lines)
            # Rolling buffer: keep last MAX_OUTPUT_CHARS
            if len(self.output) > MAX_OUTPUT_CHARS:
                self.output = self.output[-MAX_OUTPUT_CHARS:]

    def get_output(self, offset: int = 0, limit: int = 200) -> str:
        with self._lock:
            lines = self.output.split('\n')
            if offset >= len(lines):
                return "(no new output)"
            selected = lines[offset:offset + limit]
            return '\n'.join(selected)


# =========================================================================
# Process Registry (in-memory)
# =========================================================================

class ProcessRegistry:
    """Manages background processes."""

    def __init__(self):
        self._processes: dict[str, ProcessSession] = {}
        self._lock = threading.Lock()
        self._cleanup_thread: Optional[threading.Thread] = None

    def _start_cleanup(self):
        if self._cleanup_thread and self._cleanup_thread.is_alive():
            return
        self._cleanup_thread = threading.Thread(target=self._cleanup_loop, daemon=True)
        self._cleanup_thread.start()

    def _cleanup_loop(self):
        while True:
            time.sleep(60)
            self._prune_expired()

    def _prune_expired(self):
        now = time.time()
        with self._lock:
            expired = [
                sid for sid, s in self._processes.items()
                if s.exited and (now - s.started_at) > FINISHED_TTL_SECONDS
            ]
            for sid in expired:
                del self._processes[sid]
            # Also prune if too many processes
            if len(self._processes) > MAX_PROCESSES:
                sorted_procs = sorted(
                    self._processes.items(),
                    key=lambda x: x[1].started_at
                )
                to_remove = len(self._processes) - MAX_PROCESSES
                for sid, _ in sorted_procs[:to_remove]:
                    del self._processes[sid]

    def spawn(self, command: str, cwd: str = ".", use_pty: bool = False) -> ProcessSession:
        """Spawn a background process."""
        session_id = f"proc_{uuid.uuid4().hex[:12]}"
        session = ProcessSession(id=session_id, command=command, cwd=cwd)
        is_posix = os.name == "posix"
        # os.setsid 仅 POSIX 存在；Windows 直接传 None（无进程组需求）
        preexec = os.setsid if is_posix else None
        # PTY 仅 POSIX 可用，Windows 降级为管道
        use_pty = use_pty and is_posix

        argv, _ = (None, None) if use_pty else _build_shell_argv(command)

        # 后台会话同样要补 PATH，否则 ssh/git 这些命令在这里又"不存在"一次
        bg_env = os.environ.copy()
        _augment_windows_path(bg_env)

        try:
            if use_pty:
                # PTY mode for interactive tools
                import pty
                master_fd, slave_fd = pty.openpty()
                session.process = subprocess.Popen(
                    command,
                    shell=True,
                    stdin=slave_fd,
                    stdout=slave_fd,
                    stderr=slave_fd,
                    cwd=cwd,
                    env=bg_env,
                    preexec_fn=preexec,
                )
                os.close(slave_fd)
                # Read from master fd in background
                self._read_pty_output(session, master_fd)
            else:
                session.process = subprocess.Popen(
                    argv if argv else command,
                    shell=argv is None,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    cwd=cwd,
                    env=bg_env,
                    preexec_fn=preexec,
                )
                # Read output in background thread
                self._read_pipe_output(session)

            session.pid = session.process.pid

        except Exception as e:
            session.exited = True
            session.exit_code = -1
            session.output = f"Failed to start: {e}"

        with self._lock:
            self._processes[session_id] = session

        self._start_cleanup()
        return session

    def _read_pipe_output(self, session: ProcessSession):
        """Read pipe output in background thread."""
        def reader():
            try:
                for line in iter(session.process.stdout.readline, b''):
                    session.append_output(line.decode(errors='replace'))
                session.process.wait()
            except Exception:
                pass
            finally:
                session.exited = True
                session.exit_code = session.process.returncode

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()

    def _read_pty_output(self, session: ProcessSession, master_fd: int):
        """Read PTY output in background thread."""
        def reader():
            try:
                while True:
                    try:
                        data = os.read(master_fd, 4096)
                        if not data:
                            break
                        session.append_output(data.decode(errors='replace'))
                    except OSError:
                        break
                session.process.wait()
            except Exception:
                pass
            finally:
                session.exited = True
                session.exit_code = session.process.returncode
                try:
                    os.close(master_fd)
                except OSError:
                    pass

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()

    def list_all(self) -> list[dict]:
        """List all tracked processes."""
        with self._lock:
            return [
                {
                    "id": s.id,
                    "command": s.command,
                    "pid": s.pid,
                    "cwd": s.cwd,
                    "started_at": s.started_at,
                    "exited": s.exited,
                    "exit_code": s.exit_code,
                    "output_lines": s.output.count('\n'),
                    "runtime": round(time.time() - s.started_at, 1),
                }
                for s in self._processes.values()
            ]

    def poll(self, session_id: str) -> Optional[ProcessSession]:
        """Get current status of a process."""
        with self._lock:
            return self._processes.get(session_id)

    def wait(self, session_id: str, timeout: int = 30) -> Optional[ProcessSession]:
        """Wait for a process to finish."""
        session = self.poll(session_id)
        if not session:
            return None
        if session.exited:
            return session

        try:
            session.process.wait(timeout=timeout)
            session.exited = True
            session.exit_code = session.process.returncode
        except subprocess.TimeoutExpired:
            pass
        return session

    def kill(self, session_id: str) -> bool:
        """Kill a background process (whole tree on Windows)."""
        with self._lock:
            session = self._processes.get(session_id)
            if not session or not session.process:
                return False
            try:
                if os.name == "nt":
                    # os.killpg 在 Windows 不存在；旧实现这里直接 AttributeError，
                    # 后台 ssh 等进程永远杀不掉
                    _kill_tree(session.process.pid)
                else:
                    os.killpg(os.getpgid(session.process.pid), signal.SIGTERM)
                    time.sleep(0.5)
                    if session.process.poll() is None:
                        os.killpg(os.getpgid(session.process.pid), signal.SIGKILL)
                session.exited = True
                session.exit_code = -15
                return True
            except (ProcessLookupError, OSError):
                session.exited = True
                return True

    def get_log(self, session_id: str, offset: int = 0, limit: int = 200) -> str:
        """Get process output log."""
        session = self.poll(session_id)
        if not session:
            return f"Process not found: {session_id}"
        return session.get_output(offset, limit)


# Global registry
_process_registry = ProcessRegistry()


# =========================================================================
# ShellTool (unified: foreground + background + process management)
# =========================================================================

class ShellTool(Tool):
    """Execute shell commands with background support, PTY, and approval system."""

    def name(self) -> str:
        return "terminal"

    def description(self) -> str:
        return (
            "Execute shell commands. Supports foreground (default) and background modes. "
            "Background processes are tracked with session IDs for polling/killing. "
            "Dangerous commands require user approval unless auto-approve is enabled."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "Shell command to execute",
                },
                "background": {
                    "type": "boolean",
                    "description": "Run in background (returns session_id for polling). Default: false",
                    "default": False,
                },
                "timeout": {
                    "type": "integer",
                    "description": f"Max seconds to wait (foreground only, default: {FOREGROUND_DEFAULT_TIMEOUT}, max: {FOREGROUND_MAX_TIMEOUT})",
                },
                "workdir": {
                    "type": "string",
                    "description": "Working directory for this command (absolute path)",
                },
                "pty": {
                    "type": "boolean",
                    "description": "Run in pseudo-terminal (PTY) mode for interactive tools. Default: false",
                    "default": False,
                },
                "env": {
                    "type": "object",
                    "description": "Additional environment variables (dict)",
                },
            },
            "required": ["command"],
        }

    def needs_approval(self) -> bool:
        # Route every shell call through the approval callback.
        # yolo/auto-approve modes skip the callback entirely; ACP/CLI install a
        # guard that refuses dangerous commands before they run.
        return True

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        command = args["command"]
        background = args.get("background", False)
        timeout = args.get("timeout", FOREGROUND_DEFAULT_TIMEOUT)
        workdir_arg = args.get("workdir")
        workdir = workdir_arg or context.get("workspace") or "."
        use_pty = args.get("pty", False)
        extra_env = args.get("env", {})

        # 边界校验：模型显式给的 workdir 才是攻击面（此前只查 isdir，给一个
        # 工作区外绝对路径就能绕过整个 path-guard）。缺省值走宿主注入的
        # workspace / cwd，属信任链，不做强制 resolve——也避免 NOVA_WORKSPACE
        # 恰好指向不存在目录时把合法的缺省 "." 误拦。
        # NOVA_ALLOW_OUTSIDE_WORKSPACE=1 可显式豁免（对齐 file_tools）。
        if workdir_arg:
            try:
                from nova_kernel.tools.path_guard import resolve_within_workspace
                workdir = resolve_within_workspace(workdir_arg)
            except ValueError as e:
                return ToolResult(content=str(e), is_error=True)

        # Ensure workdir exists
        if workdir and not os.path.isdir(workdir):
            return ToolResult(content=f"Working directory not found: {workdir}", is_error=True)

        # Clamp timeout
        timeout = min(max(timeout or FOREGROUND_DEFAULT_TIMEOUT, 1), FOREGROUND_MAX_TIMEOUT)

        if background:
            # 背景进程走 ProcessRegistry.spawn（命令字符串 + pty），没接包装器。
            # 真要隔离时不能悄悄裸跑 —— 宁可直接拒绝，让调用方选前台。
            bg_policy = sandbox.resolve((context or {}).get("sandbox_mode"), workdir)
            if bg_policy.enforced:
                return ToolResult(
                    content=(
                        f"已拒绝：background=true 尚未接入沙箱后端（{bg_policy.backend}）。"
                        "改用前台执行，或显式设 NOVA_SANDBOX_MODE=full-access。"
                    ),
                    is_error=True,
                    metadata={**bg_policy.to_metadata(), "no_retry": True},
                )
            return self._run_background(_substitute_secrets(command, context), workdir, use_pty)
        else:
            return await self._run_foreground(
                command, workdir, timeout, extra_env, use_pty, context
            )

    def _run_background(self, command: str, workdir: str, use_pty: bool) -> ToolResult:
        """Run a command in the background."""
        session = _process_registry.spawn(command, cwd=workdir, use_pty=use_pty)

        # Wait briefly to catch immediate failures
        time.sleep(0.3)
        if session.exited and session.exit_code != 0:
            return ToolResult(
                content=f"Background command failed immediately (exit {session.exit_code}):\n{session.output}",
                is_error=True,
            )

        return ToolResult(
            content=(
                f"Background process started.\n"
                f"  Session ID: {session.id}\n"
                f"  PID: {session.pid}\n"
                f"  Command: {command}\n"
                f"  Working dir: {workdir}\n\n"
                f"Use process(action='poll', session_id='{session.id}') to check status.\n"
                f"Use process(action='log', session_id='{session.id}') to see output.\n"
                f"Use process(action='kill', session_id='{session.id}') to terminate."
            ),
            metadata={"session_id": session.id, "pid": session.pid},
        )

    async def _run_foreground(
        self, command: str, workdir: str, timeout: int,
        extra_env: dict, use_pty: bool, context: dict | None = None
    ) -> ToolResult:
        """Run a command in the foreground with timeout.

        用 to_thread 包同步 subprocess.run：
        - asyncio.create_subprocess_shell 在 ACP stdio 管道环境下（Windows Proactor）
          子进程初始化可能永久挂死，且发生在 wait_for 保护之前；
        - 同步 run + stdin=DEVNULL 与校验器同款模式，已验证可靠。
        """
        # 沙箱策略：档位决定包装与限额，是否真隔离取决于后端探测结果。
        policy = sandbox.resolve(
            (context or {}).get("sandbox_mode"), workdir
        )
        if policy.mode is sandbox.SandboxMode.READ_ONLY and not policy.enforced \
                and os.environ.get("NOVA_SANDBOX_STRICT", "0") == "1":
            return ToolResult(
                content=(
                    "已拒绝执行：当前要求 read-only 隔离，但本机没有可用后端"
                    f"（{policy.note}）。装 bwrap 或设 NOVA_SANDBOX_STRICT=0 后重试。"
                ),
                is_error=True,
                metadata={**policy.to_metadata(), "no_retry": True},
            )

        env = os.environ.copy()
        env.update(extra_env)
        env = sandbox.harden_env(env, policy.mode)
        _augment_windows_path(env)

        # <SECRET_n> 占位符 → 真值（仅内存，不落日志）
        command = _substitute_secrets(command, context)

        argv, shell_name = _build_shell_argv(command)

        # 有后端就包起来；包不上（返回 None）就保留原命令，但 metadata 会标降级。
        wrapped = sandbox.build_wrapped_argv(command, policy, workdir)
        if wrapped:
            argv, shell_name = wrapped, f"{policy.backend}:sh"

        def _sync_run() -> "subprocess.CompletedProcess":
            # 不用 subprocess.run：它超时后只 kill 父进程再 communicate()，
            # Windows 上孙进程（ssh/ping）持着 stdout 管道会让 communicate
            # 永久阻塞，worker 线程泄漏、命令"挂死"。这里超时杀整棵进程树。
            proc = subprocess.Popen(
                argv if argv else command,
                shell=argv is None,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                cwd=workdir,
                env=env,
                start_new_session=os.name != "nt",
                preexec_fn=sandbox.make_preexec_fn(),
            )
            try:
                out, _ = proc.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                _kill_tree(proc.pid)
                try:
                    out, _ = proc.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    out = b""
                raise subprocess.TimeoutExpired(
                    cmd=command, timeout=timeout, output=out
                )
            return subprocess.CompletedProcess(proc.args, proc.returncode, out, b"")

        try:
            try:
                proc = await asyncio.wait_for(asyncio.to_thread(_sync_run), timeout=timeout + 15)
            except asyncio.TimeoutError:
                return ToolResult(
                    content=f"Command timed out after {timeout}s:",
                    is_error=True,
                )
            except subprocess.TimeoutExpired as e:
                partial = (e.output or b"")[-2000:]
                text = partial.decode("utf-8", errors="replace") if partial else ""
                return ToolResult(
                    content=(
                        f"Command timed out after {timeout}s (process tree killed). "
                        f"Partial output:\n{text}"
                    ),
                    is_error=True,
                    metadata={"no_retry": True},
                )

            raw = proc.stdout or b""
            # Windows GBK/UTF-8 混合输出：先试 utf-8，失败回退 gbk
            try:
                output = raw.decode("utf-8")
            except UnicodeDecodeError:
                output = raw.decode("gbk", errors="replace")
            if not output:
                output = "(no output)"

            # Truncate very long output
            if len(output) > MAX_OUTPUT_CHARS:
                output = output[:MAX_OUTPUT_CHARS] + f"\n... (truncated at {MAX_OUTPUT_CHARS} chars)"

            if proc.returncode != 0:
                # Label the actual shell on errors so a wrong-dialect command self-corrects
                if shell_name:
                    output = f"[Shell: {shell_name}]\n" + output
                # 非零退出码是**确定性的正常结果**，不是工具故障：测试红、编译失败、
                # grep 没命中都是 0 以外的码。原来自愈器会把它当失败重跑 3 遍，
                # 同样的命令同样的 cwd，结果必然一样 —— 只是把耗时翻 3 倍，
                # 模型还看不到中间那两次。标记 no_retry，把重试的决定权交回模型。
                return ToolResult(
                    content=f"Exit code {proc.returncode}:\n{output}",
                    is_error=True,
                    metadata={"exit_code": proc.returncode, "shell": shell_name, "no_retry": True,
                              **policy.to_metadata()},
                )

            return ToolResult(content=output, metadata={"exit_code": 0, **policy.to_metadata()})

        except Exception as e:
            return ToolResult(content=f"Error executing command: {e}", is_error=True)


# =========================================================================
# ProcessManagementTool (list/poll/kill/log for background processes)
# =========================================================================

class ProcessManagementTool(Tool):
    """Manage background processes: list, poll status, kill, get logs."""

    def name(self) -> str:
        return "process"

    def description(self) -> str:
        return (
            "Manage background processes started with terminal(background=true). "
            "Actions: 'list' (show all), 'poll' (check status + new output), "
            "'log' (full output with pagination), 'wait' (block until done or timeout), "
            "'kill' (terminate)."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "poll", "log", "wait", "kill"],
                    "description": "Action to perform on background processes",
                },
                "session_id": {
                    "type": "string",
                    "description": "Process session ID (required for all actions except 'list')",
                },
                "timeout": {
                    "type": "integer",
                    "description": "Max seconds to block for 'wait' action",
                },
                "offset": {
                    "type": "integer",
                    "description": "Line offset for 'log' action (default: 0)",
                    "default": 0,
                },
                "limit": {
                    "type": "integer",
                    "description": "Max lines to return for 'log' action (default: 200)",
                    "default": 200,
                },
            },
            "required": ["action"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        action = args["action"]
        session_id = args.get("session_id")

        if action == "list":
            return self._list_processes()
        elif action == "poll":
            return self._poll_process(session_id)
        elif action == "log":
            return self._get_log(session_id, args.get("offset", 0), args.get("limit", 200))
        elif action == "wait":
            return self._wait_process(session_id, args.get("timeout", 30))
        elif action == "kill":
            return self._kill_process(session_id)
        else:
            return ToolResult(content=f"Unknown action: {action}", is_error=True)

    def _list_processes(self) -> ToolResult:
        procs = _process_registry.list_all()
        if not procs:
            return ToolResult(content="No background processes running.")
        lines = ["Background processes:\n"]
        for p in procs:
            status = "done" if p["exited"] else "running"
            exit_info = f" (exit {p['exit_code']})" if p["exited"] else ""
            lines.append(
                f"  {p['id']}  [{status}{exit_info}]  PID:{p['pid']}  "
                f"runtime:{p['runtime']}s  lines:{p['output_lines']}\n"
                f"    cmd: {p['command']}"
            )
        return ToolResult(content='\n'.join(lines))

    def _poll_process(self, session_id: str) -> ToolResult:
        if not session_id:
            return ToolResult(content="session_id is required for 'poll' action", is_error=True)
        session = _process_registry.poll(session_id)
        if not session:
            return ToolResult(content=f"Process not found: {session_id}", is_error=True)

        status = "done" if session.exited else "running"
        result_parts = [
            f"Process {session_id}: [{status}]",
            f"  PID: {session.pid}",
            f"  Command: {session.command}",
            f"  Runtime: {round(time.time() - session.started_at, 1)}s",
        ]
        if session.exited:
            result_parts.append(f"  Exit code: {session.exit_code}")

        # Show recent output
        output_lines = session.output.split('\n')
        if len(output_lines) > 50:
            recent = output_lines[-50:]
            result_parts.append(f"\nRecent output (last 50 of {len(output_lines)} lines):")
        else:
            recent = output_lines
            result_parts.append(f"\nOutput ({len(output_lines)} lines):")

        result_parts.append('\n'.join(recent))
        return ToolResult(content='\n'.join(result_parts))

    def _get_log(self, session_id: str, offset: int, limit: int) -> ToolResult:
        if not session_id:
            return ToolResult(content="session_id is required for 'log' action", is_error=True)
        log = _process_registry.get_log(session_id, offset, limit)
        return ToolResult(content=log)

    def _wait_process(self, session_id: str, timeout: int) -> ToolResult:
        if not session_id:
            return ToolResult(content="session_id is required for 'wait' action", is_error=True)
        timeout = min(max(int(timeout or 30), 1), PROCESS_WAIT_MAX_TIMEOUT)
        session = _process_registry.wait(session_id, timeout=timeout)
        if not session:
            return ToolResult(content=f"Process not found: {session_id}", is_error=True)
        if session.exited:
            return ToolResult(
                content=f"Process {session_id} finished with exit code {session.exit_code}.\n"
                        f"Output:\n{session.output[-3000:]}"
            )
        else:
            return ToolResult(
                content=f"Process {session_id} still running after {timeout}s timeout.\n"
                        f"Output so far:\n{session.output[-3000:]}"
            )

    def _kill_process(self, session_id: str) -> ToolResult:
        if not session_id:
            return ToolResult(content="session_id is required for 'kill' action", is_error=True)
        success = _process_registry.kill(session_id)
        if success:
            return ToolResult(content=f"Process {session_id} terminated.")
        else:
            return ToolResult(content=f"Process not found or already dead: {session_id}", is_error=True)
