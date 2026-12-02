# -*- coding: utf-8 -*-
"""vG -> 透明前景 + 几何标定（加边距漫水，白袜不被吃掉）

输出调试图：alpha 蒙版 + 铺深灰底的成品，用来肉眼确认抠图质量。
"""
import numpy as np
from PIL import Image
from collections import deque
import os

SRC = r"C://Users//zhaoxg//WorkBuddy//2026-11-25-07-09-27//charcand//local//vG_clean_3201_00001_.png"
OUT = r"D:\nova\animchk"
os.makedirs(OUT, exist_ok=True)
PAD = 8
WHITE_T = 249


def alpha_from_white(A, pad=PAD, t=WHITE_T):
    H, W, _ = A.shape
    P = np.full((H + pad * 2, W + pad * 2, 3), 255, np.int16)
    P[pad:pad + H, pad:pad + W] = A
    mn = P.min(axis=2)
    cand = mn >= t
    HP, WP = P.shape[:2]
    bg = np.zeros_like(cand)
    dq = deque()
    for x in range(WP):
        for y in (0, HP - 1):
            if cand[y, x]:
                bg[y, x] = True
                dq.append((y, x))
    for y in range(HP):
        for x in (0, WP - 1):
            if cand[y, x]:
                bg[y, x] = True
                dq.append((y, x))
    while dq:
        y, x = dq.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < HP and 0 <= nx < WP and cand[ny, nx] and not bg[ny, nx]:
                bg[ny, nx] = True
                dq.append((ny, nx))
    fg = ~bg
    return fg[pad:pad + H, pad:pad + W]


def soft_alpha(A, fg, feather=1.6):
    """在轮廓外侧补一层半透明羽化，避免锯齿硬边。"""
    import cv2
    a = fg.astype(np.float32)
    a = cv2.GaussianBlur(a, (0, 0), feather)
    # 靠亮度把明显背景压回 0，亮部（白袜）保持
    mn = A.min(axis=2).astype(np.float32)
    bright = np.clip((250.0 - mn) / 12.0, 0, 1)
    a = np.minimum(a, np.maximum(bright, a * 0.85))
    return np.clip(a, 0, 1)


def segs(fig, y, gap=4, minlen=5):
    idx = np.where(fig[y])[0]
    if not len(idx):
        return []
    out = []
    for s in np.split(idx, np.where(np.diff(idx) > gap)[0] + 1):
        if len(s) >= minlen:
            out.append((int(s[0]), int(s[-1])))
    return out


def main():
    im = Image.open(SRC).convert("RGB")
    A = np.asarray(im).astype(np.int16)
    H, W, _ = A.shape
    fg = alpha_from_white(A)
    al = soft_alpha(A, fg)
    print(f"前景占比 {fg.mean()*100:.1f}%")

    ys = np.where(fg.any(axis=1))[0]
    xs = np.where(fg.any(axis=0))[0]
    print(f"包围盒 x={xs.min()}..{xs.max()} y={ys.min()}..{ys.max()}")

    print("\n逐行分段")
    for y in range(ys.min(), ys.max() + 1, 40):
        print(f"  y={y:4d}  {segs(fg, y)}")

    # 调试图：蒙版 + 深灰底合成
    m = (al * 255).astype(np.uint8)
    Image.fromarray(m).save(os.path.join(OUT, "vg_alpha.png"))
    rgba = np.dstack([A.astype(np.uint8), m])
    im2 = Image.fromarray(rgba, "RGBA")
    bgr = Image.new("RGB", im2.size, (46, 48, 54))
    bgr.paste(im2, (0, 0), im2)
    bgr.save(os.path.join(OUT, "vg_on_dark.png"))
    print("\nSAVED", OUT)


if __name__ == "__main__":
    main()
