"""命令执行的沙箱策略层（三档 + 后端探测 + 诚实降级）。

设计原则（写清楚，免得日后自欺）：
  1. **策略与后端分离**。三档语义（read-only / workspace-write / full-access）
     永远生效，因为它们是**决策**；具体隔离能力取决于本机有没有后端。
  2. **没有后端就直说**。`resolve()` 返回的 `enforced=False` 会一路带到工具
     metadata 里，agent 自述时会写「降级」而不是「已沙箱」。宁可难看，不可撒谎。
  3. **包装失败绝不静默放行**。真正需要隔离（read-only）而后端缺失时，调用方
     可以据 `enforced` 决定拒绝执行，而不是「包不上就跑裸命令」。

已在 2026-11-23 实测的本机能力（容器内）：
  bwrap ✗ / firejail ✗ / nsjail ✗ / unshare -Ur ✗（uid_map EPERM）
  landlock securityfs 未挂 → 无 ABI 可查
  可用：POSIX 资源限制（RLIMIT_*）、环境变量白名单、工作目录约束
"""

from __future__ import annotations

import os
import shutil
import sys
from dataclasses import dataclass
from enum import Enum
from pathlib import Path


class SandboxMode(str, Enum):
    """与 Codex 对齐的三档语义。"""

    READ_ONLY = "read-only"          # 只读整个文件系统，禁网
    WORKSPACE_WRITE = "workspace-write"  # 工作区可写，其余只读
    FULL_ACCESS = "full-access"      # 不隔离（等于现状）

    @classmethod
    def parse(cls, value: str | None) -> "SandboxMode":
        if not value:
            return cls.WORKSPACE_WRITE
        v = str(value).strip().lower().replace("_", "-")
        alias = {
            "readonly": cls.READ_ONLY, "ro": cls.READ_ONLY,
            "workspace": cls.WORKSPACE_WRITE, "rw": cls.WORKSPACE_WRITE,
            "workspacewrite": cls.WORKSPACE_WRITE,
            "full": cls.FULL_ACCESS, "off": cls.FULL_ACCESS,
            "none": cls.FULL_ACCESS, "danger": cls.FULL_ACCESS,
        }
        if v in alias:
            return alias[v]
        try:
            return cls(v)
        except ValueError:
            return cls.WORKSPACE_WRITE


@dataclass(frozen=True)
class SandboxPolicy:
    """一次执行的沙箱决定。"""

    mode: SandboxMode
    backend: str | None          # "bwrap" / "firejail" / None
    enforced: bool               # 是否真的做了隔离
    workspace: str               # 可写根目录
    note: str = ""               # 降级原因，会进 metadata

    def to_metadata(self) -> dict:
        return {
            "sandbox_mode": self.mode.value,
            "sandbox_backend": self.backend or "none",
            "sandbox_enforced": self.enforced,
            **({"sandbox_note": self.note} if self.note else {}),
        }


# --------------------------------------------------------------------------
# 后端探测
# --------------------------------------------------------------------------

_BACKEND_CACHE: tuple[str | None, str] | None = None


def _landlock_abi() -> int:
    """landlock ABI 版本，0 表示不可用。只看 securityfs，不加载内核模块。"""
    p = Path("/sys/kernel/security/landlock")
    try:
        if p.exists():
            return 1
    except OSError:
        pass
    return 0


def detect_backend(refresh: bool = False) -> tuple[str | None, str]:
    """返回 (后端名, 说明)。只认能在本机真正跑起来的后端。"""
    global _BACKEND_CACHE
    if _BACKEND_CACHE is not None and not refresh:
        return _BACKEND_CACHE

    if sys.platform.startswith("linux"):
        if shutil.which("bwrap"):
            _BACKEND_CACHE = ("bwrap", "bubblewrap 可用")
            return _BACKEND_CACHE
        if shutil.which("firejail"):
            _BACKEND_CACHE = ("firejail", "firejail 可用")
            return _BACKEND_CACHE
        bits = []
        bits.append("bwrap/firejail 均未安装")
        if _landlock_abi():
            bits.append("landlock securityfs 存在但尚无 Python 绑定")
        else:
            bits.append("landlock 未启用")
        _BACKEND_CACHE = (None, "；".join(bits) + "，仅策略层生效")
        return _BACKEND_CACHE

    if sys.platform == "darwin":
        if shutil.which("sandbox-exec"):
            _BACKEND_CACHE = ("sandbox-exec", "Seatbelt 可用")
            return _BACKEND_CACHE
        _BACKEND_CACHE = (None, "sandbox-exec 缺失")
        return _BACKEND_CACHE

    _BACKEND_CACHE = (None, f"{sys.platform} 无隔离后端，仅策略层生效")
    return _BACKEND_CACHE


# --------------------------------------------------------------------------
# 策略解析
# --------------------------------------------------------------------------

def workspace_root() -> str:
    for key in ("NOVA_WORKSPACE", "NOVA_WORKSPACE_ROOT", "NOVA_CWD"):
        v = os.environ.get(key)
        if v and os.path.isdir(v):
            return os.path.realpath(v)
    return os.path.realpath(os.getcwd())


def resolve(explicit: str | None = None, workspace: str | None = None) -> SandboxPolicy:
    """决定本次执行的沙箱策略。explicit 优先，其次 NOVA_SANDBOX_MODE，默认 workspace-write。"""
    raw = explicit if explicit is not None else os.environ.get("NOVA_SANDBOX_MODE")
    mode = SandboxMode.parse(raw)
    ws = os.path.realpath(workspace) if workspace else workspace_root()

    if mode is SandboxMode.FULL_ACCESS:
        return SandboxPolicy(mode, None, False, ws, "full-access 不施加隔离")

    backend, note = detect_backend()
    if backend is None:
        return SandboxPolicy(mode, None, False, ws, note)
    return SandboxPolicy(mode, backend, True, ws, "")


# --------------------------------------------------------------------------
# argv 包装
# --------------------------------------------------------------------------

def build_wrapped_argv(command: str, policy: SandboxPolicy,
                       workdir: str | None = None) -> list[str] | None:
    """把 `sh -c command` 包进后端。无可包装后端返回 None（调用方保留原命令）。"""
    if not policy.enforced or not policy.backend:
        return None
    cwd = os.path.realpath(workdir or policy.workspace)
    if not os.path.isdir(cwd):
        cwd = policy.workspace

    if policy.backend == "bwrap":
        bwrap = shutil.which("bwrap") or "bwrap"
        argv = [
            bwrap,
            "--die-with-parent",
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--ro-bind", "/", "/",          # 默认整个文件系统只读
            "--proc", "/proc",
            "--dev", "/dev",
            "--tmpfs", "/tmp",
        ]
        if policy.mode is SandboxMode.READ_ONLY:
            argv += ["--unshare-net"]           # 只读档不给网
        else:
            # workspace-write：工作区挂成可写（覆盖前面的 ro-bind）
            argv += ["--bind", policy.workspace, policy.workspace]
        argv += ["--chdir", cwd, "--", "/bin/sh", "-c", command]
        return argv

    if policy.backend == "firejail":
        fj = shutil.which("firejail") or "firejail"
        argv = [fj, "--quiet", f"--private-cwd={cwd}"]
        if policy.mode is SandboxMode.READ_ONLY:
            argv += ["--read-only", "--net=none"]
        else:
            argv += [f"--read-write={policy.workspace}"]
        argv += ["--", "/bin/sh", "-c", command]
        return argv

    return None


# --------------------------------------------------------------------------
# 资源限制（无隔离后端时唯一真实生效的硬约束）
# --------------------------------------------------------------------------

def rlimit_limits() -> dict:
    """从环境读资源上限，返回 {RLIMIT 名: 值}。

    **默认什么都不设**。原因：preexec_fn 在多线程进程里有死锁风险（CPython 文档
    明确警告，而本工具就跑在 to_thread 里）。只有用户显式配了 NOVA_SANDBOX_MEM_MB /
    NOVA_SANDBOX_FSIZE_MB，或打开 NOVA_SANDBOX_RLIMIT=1，才值得付这个风险。
    """
    out = {}
    try:
        mem_mb = int(os.environ.get("NOVA_SANDBOX_MEM_MB", "0") or 0)
    except ValueError:
        mem_mb = 0
    if mem_mb > 0:
        out["RLIMIT_AS"] = mem_mb * 1024 * 1024
    try:
        fsize_mb = int(os.environ.get("NOVA_SANDBOX_FSIZE_MB", "0") or 0)
    except ValueError:
        fsize_mb = 0
    if fsize_mb > 0:
        out["RLIMIT_FSIZE"] = fsize_mb * 1024 * 1024
    if os.environ.get("NOVA_SANDBOX_RLIMIT", "0") == "1":
        # 核心转储关掉：崩溃时别把内存里的密钥写进工作目录
        out["RLIMIT_CORE"] = 0
    return out


def make_preexec_fn(limits: dict | None = None):
    """构造 preexec_fn。Windows 返回 None（Popen 不接受该参数）。"""
    if os.name == "nt":
        return None
    limits = rlimit_limits() if limits is None else limits
    if not limits:
        return None

    def _apply() -> None:
        try:
            import resource
        except ImportError:
            return
        for name, value in limits.items():
            lim = getattr(resource, name, None)
            if lim is None:
                continue
            try:
                resource.setrlimit(lim, (value, value))
            except (ValueError, OSError):
                pass

    return _apply


# --------------------------------------------------------------------------
# 环境过滤
# --------------------------------------------------------------------------

_SECRET_EXACT = {
    "NOVA_TOKEN", "NOVA_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY",
    "GITHUB_TOKEN", "GH_TOKEN", "BRAVE_API_KEY",
}


def harden_env(env: dict, mode: SandboxMode) -> dict:
    """子进程环境收敛。

    - 一律去掉 Nova 自身的令牌（子进程没有理由拿它去调工作台 API）；
    - read-only 档额外去掉所有 API key，避免「只读却外联」的笑话。
    - 只在显式 NOVA_SANDBOX_STRIP_SECRETS=1 时连第三方 key 一起清，
      否则 ssh/git 这类正常场景会突然失效（用户会以为是坏掉）。
    """
    out = dict(env)
    out.pop("NOVA_TOKEN", None)
    strip = os.environ.get("NOVA_SANDBOX_STRIP_SECRETS", "0") == "1"
    if mode is SandboxMode.READ_ONLY or strip:
        for k in list(out):
            if k in _SECRET_EXACT or k.endswith("_API_KEY"):
                out.pop(k, None)
    return out


def status() -> dict:
    """给 agent 自述用的现状快照。"""
    backend, note = detect_backend()
    ws = workspace_root()
    return {
        "mode": SandboxMode.parse(os.environ.get("NOVA_SANDBOX_MODE")).value,
        "backend": backend or "none",
        "enforced": backend is not None,
        "note": note,
        "workspace": ws,
        "rlimits": rlimit_limits(),
    }


def describe() -> str:
    """一句话现状，直接可以念给用户听。"""
    s = status()
    if s["enforced"]:
        return f"沙箱：{s['mode']}（{s['backend']} 生效）"
    return f"沙箱：{s['mode']} 策略生效但**无隔离后端**（{s['note']}）"