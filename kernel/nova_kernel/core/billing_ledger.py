"""模型调用账本：把网关回报的实付金额落盘。

为什么要这个模块：中转站（tokenrhythm）在每次响应的 usage 旁边直接给出
`cost_cny`——这是**已经算完缓存折扣和峰谷价的实付金额**。而本地价目表
（cost_tracker.MODEL_PRICING）是硬编码的 USD 表，里面压根没有这些模型，
拿它去乘 token 数只能得到一个假数。所以凡网关给了金额，就记金额；没给，
把 costSource 标成 local/none，绝不伪装成真实扣费。

落盘格式与 apps/shell/src/llm.js 的 logUsage 对齐，两边写同一个文件，
/api/gateway/usage 就能同时统计 chat 与 agent 的消耗。
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path


def ledger_path() -> Path:
    """与 Node 侧同一个 data 目录。"""
    data_dir = os.environ.get("NOVA_DATA_DIR")
    if data_dir:
        return Path(data_dir) / "gateway-usage.jsonl"
    # kernel/nova_kernel/core/ -> 上溯三级到仓库根
    return Path(__file__).resolve().parents[3] / "data" / "gateway-usage.jsonl"


def record_usage(
    usage: dict | None,
    model: str = "",
    source: str = "kernel",
    latency_ms: int = 0,
    extra: dict | None = None,
) -> dict | None:
    """记一条调用。任何异常都吞掉——记账失败绝不能拖垮对话主流程。"""
    if not usage:
        return None

    raw_cost = usage.get("cost_cny")
    if raw_cost is None:
        raw_cost = usage.get("cost")
    try:
        cost = float(raw_cost) if raw_cost is not None else None
    except (TypeError, ValueError):
        cost = None

    cached = (
        usage.get("cached_tokens")
        or usage.get("prompt_cache_hit_tokens")
        or (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
        or 0
    )

    rec = {
        "ts": int(time.time() * 1000),
        "model": model or usage.get("model", ""),
        "stream": True,
        "source": source,
        # 看板按 baseUrl 分组，缺了会多出一个 undefined 组
        "baseUrl": os.environ.get("OPENAI_BASE_URL", ""),
        "inTokens": int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0),
        "outTokens": int(usage.get("completion_tokens") or usage.get("output_tokens") or 0),
        "cachedTokens": int(cached),
        "latency": latency_ms,
        "cost": round(cost, 6) if cost is not None else 0,
        "costCny": round(cost, 6) if cost is not None else None,
        # gateway = 网关真实扣费；none = 网关没给，不做任何猜测
        "costSource": "gateway" if cost is not None else "none",
        "usageSource": "provider",
        "currency": "CNY" if cost is not None else "",
    }
    if extra:
        rec.update(extra)

    try:
        path = ledger_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError:
        return None
    return rec