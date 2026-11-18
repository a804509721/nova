"""大工具输出落盘：上下文只留首尾 + 路径

为什么在**写入时**做，而不是事后压缩：
前缀缓存按字节比。事后改写历史 = 每回合都让前缀变一次，缓存全废，
等于用「省下的重发」去换「丢掉的一折计价」，算下来更贵（实测见
data/events.jsonl：输入:输出 = 318:1，而缓存命中可达 99%）。
写入时截断只发生一次，那一条消息此后字节不变，前缀继续命中。

策略：
  <= threshold 字符      原样返回
  >  threshold 字符      全文写 <workspace>/.nova/tool-output/<ts>-<tool>-<id>.txt (0600)
                        上下文里只放：开头 head 字 + 省略说明 + 结尾 tail 字 + 文件路径

模型需要细节时可以自己 read_file 那个路径——信息没丢，只是不常驻上下文。
"""
from __future__ import annotations

import os
import re
import time
from pathlib import Path

DEFAULT_THRESHOLD = 4000
DEFAULT_HEAD = 1200
DEFAULT_TAIL = 600


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        return default


def _safe(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", str(name or "tool"))[:32]


def offload_if_large(
    content: str,
    *,
    tool: str = "tool",
    call_id: str = "",
    root: str | os.PathLike | None = None,
    threshold: int | None = None,
    head: int | None = None,
    tail: int | None = None,
) -> str:
    """超大输出写文件，返回适合进上下文的短版本。失败时原样返回。"""
    if os.environ.get("NOVA_TOOL_OFFLOAD", "1") == "0":
        return content
    if not isinstance(content, str):
        return content
    threshold = _env_int("NOVA_TOOL_OFFLOAD_CHARS", threshold or DEFAULT_THRESHOLD)
    head = _env_int("NOVA_TOOL_OFFLOAD_HEAD", head or DEFAULT_HEAD)
    tail = _env_int("NOVA_TOOL_OFFLOAD_TAIL", tail or DEFAULT_TAIL)
    if len(content) <= threshold:
        return content

    base = Path(root) if root else Path.cwd()
    out_dir = base / ".nova" / "tool-output"
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        return content

    fname = f"{int(time.time())}-{_safe(tool)}-{_safe(call_id) or 'x'}.txt"
    path = out_dir / fname
    try:
        # 0600：工具输出里可能有凭据、内网地址
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", errors="replace") as f:
            f.write(content)
    except OSError:
        return content

    omitted = len(content) - head - tail
    return (
        f"{content[:head]}\n\n"
        f"…（中间省略 {omitted:,} 字，完整输出已落盘：{path} —— "
        f"需要细节用 read_file 打开，不要凭记忆猜）…\n\n"
        f"{content[-tail:]}"
    )
