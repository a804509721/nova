#!/usr/bin/env python3
"""本次对话花了多少钱 —— 从网关账本里算。

口径说明（重要，别自作聪明）：
- 金额一律取网关回报的 cost_cny（实付，含缓存折扣与峰谷价）。
  账本里没有金额的记录（costSource=none）算 0，并单独计数，不猜。
- 「本次对话」用连续活动窗口界定：距上次统计超过 GAP_MINUTES 分钟算新对话。
  kernel 进程是共享的，拿不到 convId，所以只能用时间切分——这是已知局限，
  同一时间并行开多个对话时数字会合并计算。
"""
from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path

GAP_MINUTES = 30
DATA = Path(os.environ.get("NOVA_DATA_DIR") or (Path(__file__).resolve().parents[1] / "data"))
LEDGER = DATA / "gateway-usage.jsonl"
STATE = DATA / ".billing-session.json"


def load_records() -> list[dict]:
    out = []
    if not LEDGER.exists():
        return out
    with LEDGER.open(encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue  # 半行/坏行跳过，不让账本自杀
    return out


def load_state() -> dict:
    try:
        return json.loads(STATE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def session_start_from_ledger(recs: list[dict], now_ms: int, gap_ms: int) -> int:
    """从账本回溯当前会话起点：最后一条往前推，遇到超过 GAP_MINUTES 的空档就停。"""
    if not recs:
        return now_ms
    last_ts = int(recs[-1].get("ts") or 0)
    if not last_ts or now_ms - last_ts > gap_ms:
        return now_ms  # 账本里最新的都比空档还旧，说明是陈旧历史，从此刻起算
    start = last_ts
    for prev, cur in zip(reversed(recs[:-1]), reversed(recs[1:])):
        if int(cur.get("ts") or 0) - int(prev.get("ts") or 0) > gap_ms:
            break
        start = int(prev.get("ts") or start)
    return start


def main() -> int:
    now_ms = int(time.time() * 1000)
    recs = load_records()
    st = load_state()
    last = int(st.get("last") or 0)
    start = int(st.get("start") or 0)

    gap_ms = GAP_MINUTES * 60 * 1000
    # 会话断裂（空闲超过 GAP_MINUTES 或首次运行）才重定起点；否则沿用，
    # 保证每次运行统计的是整段会话的累计，而不是「上次报告之后的增量」。
    if not start or (last and now_ms - last > gap_ms):
        start = session_start_from_ledger(recs, now_ms, gap_ms)

    midnight = int(datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)

    def cost_of(r: dict) -> float:
        try:
            return float(r.get("costCny") if r.get("costCny") is not None else (r.get("cost") or 0))
        except (TypeError, ValueError):
            return 0.0

    sess = [r for r in recs if r.get("ts", 0) >= start]
    today = [r for r in recs if r.get("ts", 0) >= midnight]
    unmetered = [r for r in sess if r.get("costCny") is None]

    sess_cost = sum(cost_of(r) for r in sess)
    today_cost = sum(cost_of(r) for r in today)
    agent_cost = sum(cost_of(r) for r in sess if r.get("source") == "kernel")

    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"start": start, "last": now_ms}), encoding="utf-8")

    if "--json" in sys.argv:
        print(json.dumps({
            "sessionCny": round(sess_cost, 6), "todayCny": round(today_cost, 6),
            "agentCny": round(agent_cost, 6), "calls": len(sess), "unmetered": len(unmetered),
        }, ensure_ascii=False))
        return 0

    note = f"，其中 {len(unmetered)} 次无网关金额" if unmetered else ""
    print(
        f"本次对话 ¥{sess_cost:.4f}（{len(sess)} 次调用{note}；"
        f"agent 侧 ¥{agent_cost:.4f}）· 今日合计 ¥{today_cost:.4f}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())