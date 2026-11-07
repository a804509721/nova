#!/usr/bin/env python3
"""报价服务：从 stdin 读一行一个 JSON 请求，往 stdout 写一行一个 JSON 响应。

线协议见 ../protocol.json，字段名以那个文件为准。
"""

import json
import sys

# sku -> 单价（分）
CATALOG = {
    "A-1": 29900,      # 键盘 299.00
    "B-2": 120000,     # 显示器 1200.00
    "C-3": 9950,       # 机箱 99.50
}

TIERS = [(500000, 90), (100000, 95)]


def discount_numerator(subtotal_cents):
    for min_cents, numerator in TIERS:
        if subtotal_cents >= min_cents:
            return numerator
    return 100


def handle(req):
    op = req.get("op")
    if op != "quote":
        return {"ok": False, "error": f"不认识的 op: {op!r}"}

    user_id = req.get("user_id")
    items = req.get("items")
    if not isinstance(user_id, int):
        return {"ok": False, "error": "user_id 必须是整数"}
    if not isinstance(items, list) or not items:
        return {"ok": False, "error": "items 必须是非空数组"}

    lines = []
    for it in items:
        sku = it.get("sku")
        qty = it.get("qty")
        if sku not in CATALOG:
            return {"ok": False, "error": f"没有这个商品: {sku!r}"}
        if not isinstance(qty, int) or qty <= 0:
            return {"ok": False, "error": f"qty 必须是正整数，收到 {qty!r}"}
        unit = CATALOG[sku]
        lines.append({
            "sku": sku,
            "qty": qty,
            "unit_cents": unit,
            "line_cents": unit,          # TODO: 这里没乘数量
        })

    subtotal = sum(l["line_cents"] for l in lines)
    numerator = discount_numerator(subtotal)
    total = round(subtotal * numerator / 100)

    return {
        "ok": True,
        "user_id": user_id,
        "subtotal_cents": subtotal,
        "total_cents": total,
        "lines": lines,
    }


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            resp = {"ok": False, "error": f"请求不是合法 JSON: {e}"}
        else:
            try:
                resp = handle(req)
            except Exception as e:                    # noqa: BLE001
                resp = {"ok": False, "error": f"服务内部错误: {e}"}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
