"""
区域生长法追踪手臂中线（稳定版）。

逐行独立检测会跳变（长发阴影、躯干暗边都会被误判），
改为从手腕锚点出发向上/向下生长：每行只在「上一行位置 ±W 窗口」内找暗段，
取离上一行最近的段中心。锚点用连通域实测的手套位置。
"""
import os
import numpy as np
import cv2
from PIL import Image

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SRC = os.path.join(ROOT, 'apps', 'shell', 'web', 'assets', 'assistant', 'puppet_v2')

B = np.array(Image.open(os.path.join(SRC, 'base.webp')).convert('RGBA')).astype(int)
H, W = B.shape[:2]
lum = B[:, :, :3].mean(axis=2)
alpha = B[:, :, 3]
dark = (lum < 145) & (alpha > 60)


def grow(start_xy, y_end, win=28, min_w=12, max_w=100):
    """从 start_xy 沿 y 方向逐行生长，返回 [(x, y, w), ...]."""
    sx, sy = start_xy
    step = 1 if y_end > sy else -1
    out = [(float(sx), sy, 30.0)]
    cx = float(sx)
    for y in range(sy + step, y_end + step, step):
        row = dark[y]
        lo, hi = int(max(0, cx - win)), int(min(W, cx + win))
        xs = np.where(row[lo:hi])[0] + lo
        if not len(xs):
            out.append((cx, y, None))
            continue
        segs = np.split(xs, np.where(np.diff(xs) > 2)[0] + 1)
        best = None
        for s in segs:
            x0, x1 = s[0], s[-1]
            w = x1 - x0 + 1
            if not (min_w <= w <= max_w):
                continue
            c = (x0 + x1) / 2
            if best is None or abs(c - cx) < abs(best[0] - cx):
                best = (c, w)
        if best is None:
            out.append((cx, y, None))
            continue
        cx = cx * 0.35 + best[0] * 0.65          # 惯性平滑，避免单行抖动带偏
        out.append((cx, y, float(best[1])))
    return out


def trace(side):
    # 锚点：手套中心实测 (220,520)，右臂镜像
    anchor = (220, 520) if side == 'l' else (W - 220, 520)
    up = grow(anchor, 228)                       # 向上追到肩
    dn = grow(anchor, 572)[1:]                   # 向下追到手底
    seq = list(reversed(up)) + dn
    ys = np.array([s[1] for s in seq], float)
    xs = np.array([s[0] for s in seq], float)
    ws = np.array([s[2] if s[2] else np.nan for s in seq], float)
    # 宽度中值填充
    if np.isnan(ws).any():
        med = np.nanmedian(ws)
        ws = np.where(np.isnan(ws), med, ws)
    # 平滑 x，去掉残余抖动
    k = 25
    xs_s = np.array([np.median(xs[max(0, i - k // 2): i + k // 2 + 1]) for i in range(len(xs))])
    ws_s = np.array([np.median(ws[max(0, i - k // 2): i + k // 2 + 1]) for i in range(len(ws))])
    print(f'  [{side}] 顶部 x={xs_s[0]:.0f}@{ys[0]:.0f}  底部 x={xs_s[-1]:.0f}@{ys[-1]:.0f}  均宽={ws_s.mean():.0f}')
    path = [(float(xs_s[i]), float(ys[i]), float(ws_s[i])) for i in range(0, len(ys), 30)]
    if path[-1][1] != ys[-1]:
        path.append((float(xs_s[-1]), float(ys[-1]), float(ws_s[-1])))
    return path


print('区域生长追踪:')
pl = trace('l')
pr = trace('r')
for nm, p in (('L', pl), ('R', pr)):
    print(f'{nm}_PATH = [' + ', '.join(f'({round(x)},{round(y)},{round(w)})' for x, y, w in p) + ']')
