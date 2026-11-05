"""Workspace confinement for every path-based tool in the kernel.

The kernel runs with cwd = workspace, but cwd is not a security boundary:
a model-supplied absolute path, a ``~`` expansion or a symlink can point
anywhere on the host. All file tools funnel through resolve_within_workspace().

Set NOVA_ALLOW_OUTSIDE_WORKSPACE=1 to opt out when the agent is explicitly
asked to work on a path outside the workspace.
"""

from __future__ import annotations

import os

ENV_ROOT = "NOVA_WORKSPACE"
ENV_OPT_OUT = "NOVA_ALLOW_OUTSIDE_WORKSPACE"


def resolve_within_workspace(path: str, root: str | None = None) -> str:
    """Return an absolute real path, raising ValueError if it escapes root."""
    base = os.path.realpath(
        os.path.abspath(root or os.environ.get(ENV_ROOT) or os.getcwd())
    )
    raw = os.path.expanduser(path or ".")
    # 相对路径一律以工作区根解析，避免 cwd 与 NOVA_WORKSPACE 不一致时误判。
    if not os.path.isabs(raw):
        raw = os.path.join(base, raw)
    resolved = os.path.realpath(os.path.abspath(raw))
    if os.environ.get(ENV_OPT_OUT) == "1":
        return resolved
    try:
        inside = os.path.commonpath([base, resolved]) == base
    except ValueError:
        # Different drives on Windows have no common path.
        inside = False
    if not inside:
        raise ValueError(
            f"路径越界：{resolved} 不在工作区 {base} 内。"
            f"如需操作工作区外的路径，请设置 {ENV_OPT_OUT}=1"
        )
    return resolved
