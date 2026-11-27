#!/usr/bin/env python3
"""为公众号长文生成配图（纯手绘，无水印，和正文数据一一对应）。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw
from wx_draft import _load_font

BG, INK, MUTED = "#F7F9FC", "#1A2233", "#6B7787"
ACCENT, RED, LINE = "#3B82F6", "#E5484D", "#DDE3EC"


def center(d, y, text, size, fill, W):
    f = _load_font(size)
    tw = d.textlength(text, font=f)
    d.text(((W - tw) / 2, y), text, font=f, fill=fill)


def fig_breaks(path):
    """三处断链：写 -> 炼 -> 取 的环形，中间是断口"""
    W, H = 1200, 640
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    center(d, 52, "记忆闭环的三处断点", 36, INK, W)
    center(d, 104, "任何一环断掉，用户情绪上只会收到一句话：它又忘了我", 20, MUTED, W)

    nodes = [("写", "什么时候该记"), ("炼", "事实怎么变成规律"), ("取", "下一轮捞哪几条")]
    nw, nh, gap = 260, 132, 86
    total = nw * 3 + gap * 2
    x0, y = (W - total) / 2, 250

    for i, (big, small) in enumerate(nodes):
        x = x0 + i * (nw + gap)
        d.rounded_rectangle([x, y, x + nw, y + nh], radius=16, fill="#FFFFFF", outline=LINE, width=2)
        f1, f2 = _load_font(30), _load_font(17)
        tw = d.textlength(big, font=f1)
        d.text((x + (nw - tw) / 2, y + 30), big, font=f1, fill=INK)
        tw2 = d.textlength(small, font=f2)
        d.text((x + (nw - tw2) / 2, y + 82), small, font=f2, fill=MUTED)

        if i < 2:  # 断口
            cx = x + nw + gap / 2
            cy = y + nh / 2
            d.line([(x + nw + 10, cy), (cx - 16, cy)], fill=LINE, width=3)
            d.line([(cx + 16, cy), (x + nw + gap - 10, cy)], fill=LINE, width=3)
            d.line([(cx - 12, cy - 14), (cx + 12, cy + 14)], fill=RED, width=4)
            d.line([(cx + 12, cy - 14), (cx - 12, cy + 14)], fill=RED, width=4)

    center(d, 470, "我把这三处都堵上了，代价是三轮重写记忆层", 20, MUTED, W)
    d.line([(180, 452), (1020, 452)], fill=LINE, width=1)
    img.save(path, "PNG")
    return path


def fig_layers(path):
    """分层淘汰：长条表示留存强度"""
    W, H = 1200, 680
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    center(d, 52, "分层淘汰：谁留下，谁被忘掉", 36, INK, W)
    center(d, 104, "pinned 标签永不淘汰，其余按命中率和老化打分", 20, MUTED, W)

    rows = [
        ("硬约束 · 永久", "称呼、口令、红线", 900, ACCENT, "priority = 100"),
        ("规律与偏好 · 长期", "晋升后的 lesson / preference", 620, "#6C8CD5", "score > 0 留存"),
        ("事实流 · 90 天", "一次性上下文、临时结论", 340, "#9FB0CB", "-1 / 45 天老化"),
    ]
    x0, y, bh, gap = 150, 210, 78, 46
    for name, sub, w, color, note in rows:
        d.rounded_rectangle([x0, y, x0 + w, y + bh], radius=12, fill=color)
        f1, f2 = _load_font(21), _load_font(16)
        d.text((x0 + 24, y + 14), name, font=f1, fill="#FFFFFF")
        d.text((x0 + 24, y + 46), sub, font=f2, fill="#EAF0FB")
        d.text((x0 + w + 24, y + bh / 2 - 12), note, font=_load_font(18), fill=MUTED)
        y += bh + gap

    center(d, 604, "后果：单轮注入从 12k 降到 1.8k token，回答速度肉眼可见变快", 20, MUTED, W)
    img.save(path, "PNG")
    return path


if __name__ == "__main__":
    out = "/tmp/figs"
    os.makedirs(out, exist_ok=True)
    print(fig_breaks(f"{out}/fig1.png"))
    print(fig_layers(f"{out}/fig2.png"))
