#!/usr/bin/env python3
"""公众号日更通用配图生成器。

不靠模型画示意图（会失真），而是从成稿结构里机械提取真实要素：
  - H1 标题 + H2 小节 -> 「本文路线图」卡片图
  - 加粗结论句        -> 「三句话结论」金句图
图和正文数据一一对应，四类题材（code/model/news/wb）通用。

用法
    python3 auto_figs.py --file post.md --kind model --dir workspace/
    # 直接改写 post.md，在合适位置插入 ![...](xxx.png) 引用
"""
from __future__ import annotations

import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wx_draft import KIND_THEME, _load_font  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

W = 1200


def _hex(c: str) -> tuple[int, int, int]:
    c = c.lstrip("#")
    return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)


def _mix(a: tuple[int, int, int], b: tuple[int, int, int], k: float) -> tuple[int, int, int]:
    return tuple(int(a[i] + (b[i] - a[i]) * k) for i in range(3))  # type: ignore[return-value]


def _base(H: int, accent: str):
    """深色渐变 + 细网格底，返回 img/draw。"""
    r, g, b = _hex(accent)
    deep = (int(r * 0.16), int(g * 0.16), int(b * 0.22))
    mid = (int(r * 0.34), int(g * 0.34), int(b * 0.44))
    img = Image.new("RGB", (W, H), deep)
    d = ImageDraw.Draw(img)
    for y in range(H):
        for x in range(0, W, 4):
            d.rectangle([x, y, x + 4, y + 1], fill=_mix(deep, mid, x / W * 0.5 + y / H * 0.5))
    grid = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    for x in range(0, W, 50):
        gd.line([(x, 0), (x, H)], fill=(255, 255, 255, 10), width=1)
    for y in range(0, H, 50):
        gd.line([(0, y), (W, y)], fill=(255, 255, 255, 10), width=1)
    img = Image.alpha_composite(img.convert("RGBA"), grid).convert("RGB")
    return img, ImageDraw.Draw(img)  # draw 必须重新绑定到合成后的图


def _wrap(text: str, font, max_w: int, d) -> list[str]:
    """按 token 断行，英文单词不拆开。"""
    lines, cur = [], ""
    for t in re.findall(r"[A-Za-z0-9][A-Za-z0-9._/-]*|.", text):
        if d.textlength(cur + t, font=font) <= max_w:
            cur += t
        else:
            if cur:
                lines.append(cur)
            cur = t
    if cur:
        lines.append(cur)
    return lines


def _clean(s: str) -> str:
    """去掉 Markdown 记号，配图里只留纯文本。"""
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    return re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s).strip()


def parse(md: str):
    title = ""
    m = re.search(r"^#\s+(.+)$", md, re.M)
    if m:
        title = _clean(m.group(1))
    h2s = [_clean(x) for x in re.findall(r"^##\s+(.+)$", md, re.M)]
    # 辅助小节（来源/参考/附录）不是正文骨架，别塞进路线图
    aux = ("信息来源", "参考资料", "参考来源", "附录", "引用来源", "资料来源")
    h2s = [h for h in h2s if not any(a in h for a in aux)]
    h2s = [re.sub(r"^[一二三四五六七八九十]+[、.]\s*", "", h) for h in h2s]
    # 只取独占一行的加粗段落（作者写下的结论），不抓行内短语
    keys = []
    for x in re.findall(r"^\*\*([^*\n]+)\*\*\s*$", md, re.M):
        x = _clean(x)
        x = re.sub(r"^(教训|结论|关键点|重点)[:：]\s*", "", x)
        if len(x) >= 14 and x not in keys:
            keys.append(x)
    return title, h2s, keys


def fig_map(title: str, h2s: list[str], kind: str, path: str) -> str:
    """本文路线图：标题 + 编号小节卡片，让读者先看到骨架。"""
    th = KIND_THEME[kind]
    accent = th["accent"]
    n = max(1, min(len(h2s), 6))
    H = 300 + n * 128
    img, d = _base(H, accent)
    ar, ag, ab = _hex(accent)

    d.text((70, 48), "本文路线图", font=_load_font(22), fill=(ar, ag, ab))
    ft = _load_font(40)
    for j, ln in enumerate(_wrap(title, ft, W - 140, d)[:2]):
        d.text((70, 82 + j * 52), ln, font=ft, fill=(255, 255, 255))
    y0 = 82 + min(2, len(_wrap(title, ft, W - 140, d))) * 52 + 26

    for i, h in enumerate(h2s[:n]):
        y = y0 + i * 128
        d.rounded_rectangle([70, y, W - 70, y + 106], radius=14,
                            fill=(255, 255, 255), outline=(ar, ag, ab), width=2)
        d.rounded_rectangle([70, y, 132, y + 106], radius=14, fill=accent)
        d.rectangle([108, y, 132, y + 106], fill=accent)  # 补圆角右侧
        d.text((84, y + 32), f"{i+1:02d}", font=_load_font(30), fill=(255, 255, 255))
        fh = _load_font(24)
        txt = h if len(h) <= 34 else h[:33] + "…"
        d.text((156, y + 20), txt, font=fh, fill=(36, 50, 71))
        sub = ["现象", "原因", "处置", "结果"][i % 4]
        d.text((158, y + 62), sub, font=_load_font(17), fill=(110, 125, 145))

    img.save(path, "PNG")
    return path


def fig_keys(keys: list[str], kind: str, path: str) -> str:
    """三句话结论：把正文里的加粗结论做成金句卡，不编造内容。"""
    th = KIND_THEME[kind]
    accent = th["accent"]
    ks = keys[:3]
    n = max(1, len(ks))
    H = 120 + n * 150
    img, d = _base(H, accent)
    r, g, b = _hex(accent)

    d.text((70, 42), "三句话结论", font=_load_font(23), fill=(r, g, b))
    d.text((W - 250, 46), "NOVA · 每日技术贴", font=_load_font(17), fill=(150, 170, 196))

    for i, k in enumerate(ks):
        y = 100 + i * 150
        d.rounded_rectangle([70, y, W - 70, y + 128], radius=14,
                            fill=(255, 255, 255))
        d.rounded_rectangle([70, y, 76, y + 128], radius=3, fill=accent)
        d.text((100, y + 22), "“", font=_load_font(34), fill=accent)
        fk = _load_font(21 if len(k) <= 70 else 19)
        lines = _wrap(k, fk, W - 250, d)[:3]
        for j, ln in enumerate(lines):
            d.text((142, y + 26 + j * 30), ln, font=fk, fill=(36, 50, 71))

    img.save(path, "PNG")
    return path


def generate(md_path: str, kind: str, outdir: str) -> list[str]:
    """生成配图并把引用写回 md，返回生成的文件路径列表。"""
    md = open(md_path, encoding="utf-8").read()
    title, h2s, keys = parse(md)
    if not h2s and not keys:
        return []

    os.makedirs(outdir, exist_ok=True)
    made: list[str] = []
    inserts: list[tuple[int, str]] = []

    if len(h2s) >= 2:
        p = os.path.join(outdir, "post-map.png")
        fig_map(title, h2s, kind, p)
        made.append(p)
        # 插到第一个 ## 小节之前
        idx = md.find("\n## ")
        if idx < 0:
            idx = len(md)
        inserts.append((idx, f"\n![本文路线图：{title}](post-map.png)\n"))

    if len(keys) >= 2:
        p = os.path.join(outdir, "post-keys.png")
        fig_keys(keys, kind, p)
        made.append(p)
        # 插到「信息来源」小节之前，没有就放末尾
        m = re.search(r"^#{1,3}\s*信息来源", md, re.M)
        idx = m.start() if m else len(md)
        inserts.append((idx, "\n![三句话结论](post-keys.png)\n"))

    for idx, text in sorted(inserts, reverse=True):
        md = md[:idx] + text + md[idx:]
    open(md_path, "w", encoding="utf-8").write(md)
    return made


def main() -> None:
    ap = argparse.ArgumentParser(description="公众号日更配图生成")
    ap.add_argument("--file", required=True)
    ap.add_argument("--kind", default="code", choices=list(KIND_THEME))
    ap.add_argument("--dir", default="", help="配图输出目录，默认 md 所在目录")
    args = ap.parse_args()
    outdir = args.dir or os.path.dirname(os.path.abspath(args.file))
    made = generate(args.file, args.kind, outdir)
    for p in made:
        print(p)


if __name__ == "__main__":
    main()
