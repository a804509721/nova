# -*- coding: utf-8 -*-
"""vG 定稿母版几何标定：找出背景阈值、轮廓分段、肩/肘/腕/髋/裙摆/膝/踝位置。

只读分析，不改任何文件。
"""
import numpy as np
from PIL import Image

SRC = r"C:\Users\zhaoxg\WorkBuddy\2026-11-25-07-09-27\charcand\local\vG_3102_00001_.png"

im = Image.open(SRC).convert("RGB")
A = np.asarray(im).astype(np.int16)
H, W, _ = A.shape
mn = A.min(axis=2)

print(f"原图 {W}x{H}")

# ---- 1) 背景阈值判定 ----
print("\n[1] 亮度分布（min channel）")
for t in (250, 252, 253, 254, 255):
    print(f"  min>={t}: {(mn>=t).mean()*100:5.1f}%  px={int((mn>=t).sum())}")

# 边界处取样：确认边框一圈就是背景色
edge = np.concatenate([mn[0, :], mn[-1, :], mn[:, 0], mn[:, -1]])
print(f"  边框 min 通道: min={edge.min()} p1={np.percentile(edge,1):.0f} 中位={np.median(edge):.0f}")
print(f"  边框 RGB 中位: {np.median(A[0,:,:],axis=0)}")

# ---- 2) 用「从边界漫水」得到背景，避免吃掉白袜 ----
def flood_bg(mask_white):
    """mask_white: 可能是背景的像素(接近纯白)。从四边漫水，只保留与边界连通的。"""
    from collections import deque
    seen = np.zeros_like(mask_white, dtype=bool)
    dq = deque()
    for x in range(W):
        for y in (0, H - 1):
            if mask_white[y, x] and not seen[y, x]:
                seen[y, x] = True
                dq.append((y, x))
    for y in range(H):
        for x in (0, W - 1):
            if mask_white[y, x] and not seen[y, x]:
                seen[y, x] = True
                dq.append((y, x))
    while dq:
        y, x = dq.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < H and 0 <= nx < W and mask_white[ny, nx] and not seen[ny, nx]:
                seen[ny, nx] = True
                dq.append((ny, nx))
    return seen

bg = flood_bg(mn >= 250)
print(f"\n[2] 漫水背景占比 {bg.mean()*100:.1f}%（空白但非联通的白袜会被保留）")
fig = ~bg
print(f"  前景占比 {fig.mean()*100:.1f}%")

ys = np.where(fig.any(axis=1))[0]
xs = np.where(fig.any(axis=0))[0]
print(f"  包围盒 x={xs.min()}..{xs.max()} y={ys.min()}..{ys.max()}")

# ---- 3) 逐行分段 ----
def segs(y, gap=4, minlen=6):
    idx = np.where(fig[y])[0]
    if not len(idx):
        return []
    out = []
    for s in np.split(idx, np.where(np.diff(idx) > gap)[0] + 1):
        if len(s) >= minlen:
            out.append((int(s[0]), int(s[-1]), int(len(s))))
    return out

print("\n[3] 逐行分段（每 40 行）")
for y in range(ys.min(), ys.max() + 1, 40):
    print(f"  y={y:4d}  {segs(y)}")
