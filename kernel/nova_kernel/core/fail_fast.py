"""失败即停（fail-fast）：同一个操作反复失败就终止本轮。

为什么单独抽成无依赖模块：

1. **可单测**。放进 agent_loop 里测它就得把 pydantic / httpx / openai 整个
   依赖链拖起来，于是没人写测试；抽出来之后只用标准库。
2. **策略与循环解耦**。以后要改成「按错误类型分级熔断」（比如网络抖动不
   熔断、权限错误立刻熔断），只动这一个文件，不碰 1000 行的主循环。

判据刻意做成「同一工具 + 同一份参数」而不是「同一工具」：
一个任务里连续读十个不存在的路径，是模型在探索；连续三次读同一个不
存在的路径，才是打转。
"""
from __future__ import annotations

import json
from typing import Any

# 阈值取 3：一次可能是环境瞬时问题，两次可能是换写法前的一次摸索，
# 三次同样的调用拿到三次同样的错误，就是死循环。
TOOL_FAIL_FAST_REPEAT = 3


def failure_key(tool_name: str, arguments: Any) -> str:
    """同一工具 + 同一份参数 = 同一个失败键（参数键序无关、限长）。"""
    try:
        raw = json.dumps(arguments, sort_keys=True, ensure_ascii=False, default=str)
    except Exception:  # noqa: BLE001 - 序列化失败就退化成名字级
        raw = str(arguments)
    return f"{tool_name or '?'}::{raw[:200]}"


def note_failure(
    counter: dict[str, int],
    tool_name: str,
    arguments: Any,
    content: Any,
    is_error: bool,
) -> str | None:
    """记一次工具结果；到达阈值时返回终止原因，否则 None。

    成功即清零：模型换了写法并且成功之后，这个键的历史不再算数，
    否则一次早期失败会跟着它一辈子。
    """
    key = failure_key(tool_name, arguments)
    if not is_error:
        counter.pop(key, None)
        return None

    repeat = counter.get(key, 0) + 1
    counter[key] = repeat
    if repeat < TOOL_FAIL_FAST_REPEAT:
        return None

    detail = str(content or "")[:300]
    return (
        f"同一个操作连续失败 {repeat} 次，已停止本轮：{tool_name}。"
        f"最后一次错误：{detail}。"
        "请先修掉前置条件或换一种做法，不要重复同一条命令。"
    )
