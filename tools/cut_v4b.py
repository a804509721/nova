# -*- coding: utf-8 -*-
"""vG 定稿 -> puppet_v4 分层（第二版：按颜色分离头发，整条手臂含手一起切）

要点：
  1) 头发是深色（V<100）且与头部连通 → 连通域取出 hair_cc，头发归 head 层
  2) 手臂区 = fg ∩ 几何区域(内边界拟合线以内) ∩ 非头发；被头发盖住的那块用 inpaint 补成袖子灰，
     这样手臂转动时不会出现"头发形状的洞"
  3) 手掌/手指形状破碎，不能逐行取段 → 一律用几何区域，整只手一次带走
  4) head = (y<neck 的 fg) ∪ hair_cc，绕颈旋转，马尾跟着头走（更自然）
"""
import json
import os
from collections import deque

import cv2
import numpy as np
from PIL import Image

SRC = r"C:\Users\zhaoxg\WorkBuddy\2026-11-25-07-09-27\charcand\local\vG_clean_3201_00001_.png"
DST = r"D:\nova\apps\shell\web\assets\assistant\puppet_v4"
DBG = r"D:\nova\animchk"

CW, CH = 768, 1024
WHITE_T = 249
PAD = 8
FIG_H, FEET_Y, CX = 1000, 1012, 384

NECK_Y = 232
SHOULDER_Y = 450
ELBOW_RATIO = 0.56
HAIR_V = 100


def fg_mask(A):
    H, W, _ = A.shape
    P = np.full((H + PAD * 2, W + PAD * 2, 3), 255, np.int16)
    P[PAD:PAD + H, PAD:PAD + W] = A
    cand = P.min(axis=2) >= WHITE_T
    bg = np.zeros_like(cand)
    dq = deque()
    HP, WP = P.shape[:2]
    for x in range(WP):
        for y in (0, HP - 1):
            if cand[y, x] and not bg[y, x]:
                bg[y, x] = True
                dq.append((y, x))
    for y in range(HP):
        for x in (0, WP - 1):
            if cand[y, x] and not bg[y, x]:
                bg[y, x] = True
                dq.append((y, x))
    while dq:
        y, x = dq.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < HP and 0 <= nx < WP and cand[ny, nx] and not bg[ny, nx]:
                bg[ny, nx] = True
                dq.append((ny, nx))
    return (~bg)[PAD:PAD + H, PAD:PAD + W]


def segments(fg, y, gap=4, minlen=5):
    idx = np.where(fg[y])[0]
    if not len(idx):
        return []
    return [(int(s[0]), int(s[-1])) for s in np.split(idx, np.where(np.diff(idx) > gap)[0] + 1)
            if len(s) >= minlen]


def build():
    os.makedirs(DST, exist_ok=True)
    os.makedirs(DBG, exist_ok=True)
    img = Image.open(SRC).convert("RGB")
    A = np.asarray(img).astype(np.int16)
    H, W, _ = A.shape
    fg = fg_mask(A)
    V = A.max(axis=2)
    print(f"原图 {W}x{H} 前景 {fg.mean()*100:.1f}%")

    ys = np.where(fg.any(axis=1))[0]
    xs = np.where(fg.any(axis=0))[0]
    top, bot, left, right = int(ys.min()), int(ys.max()), int(xs.min()), int(xs.max())

    # ---- 头发：深色连通域，起点取最上方的深色像素 ----
    dark = ((V < HAIR_V) & fg).astype(np.uint8)
    n, lab = cv2.connectedComponents(dark, connectivity=8)
    ty = top + 12
    xs0 = np.where(dark[ty])[0]
    seed_lab = lab[ty, int(np.median(xs0))] if len(xs0) else lab[np.where(dark)[0][0], np.where(dark)[1][0]]
    hair = lab == seed_lab
    print(f"头发连通域 覆盖 {hair.mean()*100:.1f}%  底部 y={np.where(hair.any(axis=1))[0].max()}")

    # ---- 裙摆 ----
    hem = None
    for y in range(int(top + 0.45 * (bot - top)), int(top + 0.75 * (bot - top))):
        s = segments(fg, y)
        if len(s) == 2 and s[0][1] < s[1][0] and min(s[0][1] - s[0][0], s[1][1] - s[1][0]) > 40:
            if all(len(segments(fg, yy)) >= 2 for yy in range(y, min(y + 30, bot))):
                hem = y
                break
    print("裙摆 y =", hem)

    # ---- 手臂内边界：用 560..760 行里"独立且够亮"的段拟合直线 ----
    def fit_inner(side):
        pts = []
        for y in range(SHOULDER_Y + 90, min(760, hem - 20)):
            s = segments(fg, y)
            if len(s) < 2:
                continue
            seg = s[0] if side == "l" else s[-1]
            other = s[1] if side == "l" else s[-2]
            if side == "l" and seg[1] + 5 >= other[0]:
                continue
            if side == "r" and seg[0] - 5 <= other[1]:
                continue
            if seg[1] - seg[0] < 30:
                continue
            if np.mean(V[y, seg[0]:seg[1] + 1]) < 110:
                continue
            pts.append((y, seg[1] if side == "l" else seg[0]))
        pts = np.array(pts, np.float32)
        a, b = np.polyfit(pts[:, 0], pts[:, 1], 1)
        print(f"  内边界 {side}: x = {a:.3f}*y + {b:.1f}  样本 {len(pts)}")
        return a, b

    al, bl = fit_inner("l")
    ar, br = fit_inner("r")

    Y, X = np.mgrid[0:H, 0:W].astype(np.float32)
    inner_l = al * Y + bl
    inner_r = ar * Y + br

    # ---- 手臂中轴 + 管状掩码（把手掌一起带走）----
    def arm_axis(side):
        """用中段 120 行（分离可靠区）拟合直线，再上下延伸，避免取到躯干段。"""
        ys_, cs = [], []
        for y in range(SHOULDER_Y + 130, min(770, hem - 25)):
            s_ = segments(fg, y)
            if len(s_) < 2:
                continue
            seg = s_[0] if side == "l" else s_[-1]
            oth = s_[1] if side == "l" else s_[-2]
            if side == "l" and seg[1] + 6 >= oth[0]:
                continue
            if side == "r" and seg[0] - 6 <= oth[1]:
                continue
            if seg[1] - seg[0] < 30:
                continue
            ys_.append(y)
            cs.append((seg[0] + seg[1]) / 2)
        ys_ = np.array(ys_, np.float32)
        cs = np.array(cs, np.float32)
        a_, b_ = np.polyfit(ys_, cs, 1)
        y0, y1 = SHOULDER_Y + 60, 835.0
        return (a_ * y0 + b_, y0), (a_ * y1 + b_, y1)

    def tube(p0, p1, r):
        vx, vy = p1[0] - p0[0], p1[1] - p0[1]
        L2 = vx * vx + vy * vy
        t = ((X - p0[0]) * vx + (Y - p0[1]) * vy) / L2
        tc = np.clip(t, 0, 1)
        dx = X - (p0[0] + tc * vx)
        dy = Y - (p0[1] + tc * vy)
        return (np.hypot(dx, dy) <= r) & (t >= 0) & (t <= 1.15)

    axl = arm_axis("l")
    axr = arm_axis("r")
    print(f"左臂轴 {axl[0][0]:.0f},{axl[0][1]:.0f} -> {axl[1][0]:.0f},{axl[1][1]:.0f}")
    print(f"右臂轴 {axr[0][0]:.0f},{axr[0][1]:.0f} -> {axr[1][0]:.0f},{axr[1][1]:.0f}")

    R_ARM = 64
    # 肩部圆关节：切口是以枢轴为圆心、半径=袖子半宽的圆弧，旋转时切口自吻合，不露角也不留洞
    def joint_cut(side, ax_):
        y_cut = float(ax_[0][1])
        px = float(ax_[0][0])
        s_ = segments(fg, int(y_cut))
        w = 0
        for seg in s_:
            if seg[0] <= px <= seg[1]:
                w = seg[1] - seg[0]
        if w < 40 or w > 140:
            # 该行手臂与躯干粘连，退回实测袖宽（左右同一件外套）
            w = 104
        Rj = max(34.0, w / 2 + 2)
        d = np.hypot(X - px, Y - y_cut)
        return (px, y_cut), Rj, d >= Rj
    pjl, Rjl, cutl = joint_cut("l", axl)
    pjr, Rjr, cutr = joint_cut("r", axr)
    print(f"肩关节 左 {pjl} R={Rjl:.0f}   右 {pjr} R={Rjr:.0f}")
    arm_l = fg & tube(axl[0], axl[1], R_ARM) & cutl
    arm_r = fg & tube(axr[0], axr[1], R_ARM) & cutr
    # 连通域清理：只留包含手部的那块，防止管子误连到躯干
    def keep_cc(mask, seed_xy):
        n, lab = cv2.connectedComponents(mask.astype(np.uint8), connectivity=8)
        sx, sy = int(seed_xy[0]), int(seed_xy[1])
        if not mask[sy, sx]:
            ys2, xs2 = np.where(mask)
            if not len(ys2):
                return mask
            k = np.argmin((xs2 - sx) ** 2 + (ys2 - sy) ** 2)
            sy, sx = ys2[k], xs2[k]
        return lab == lab[sy, sx]

    arm_l = keep_cc(arm_l, (int(axl[1][0]), int(min(axl[1][1] + 40, bot - 5))))
    arm_r = keep_cc(arm_r, (int(axr[1][0]), int(min(axr[1][1] + 40, bot - 5))))
    def clean(m, minarea=140):
        n_, lb, st, _ = cv2.connectedComponentsWithStats(m.astype(np.uint8), connectivity=8)
        bad = [i for i in range(1, n_) if st[i, 4] < minarea]
        return m & ~np.isin(lb, bad)

    arm_l = clean(arm_l)
    arm_r = clean(arm_r)
    print(f"左臂 {arm_l.sum()} px  右臂 {arm_r.sum()} px")
    # ---- 腿 ----
    leg_l = np.zeros((H, W), bool)
    leg_r = np.zeros((H, W), bool)
    for y in range(hem - 6, bot + 1):
        s = segments(fg, y)
        if len(s) < 2:
            continue
        leg_l[y, s[0][0]:s[0][1] + 1] = True
        leg_r[y, s[-1][0]:s[-1][1] + 1] = True
    leg_l &= fg
    leg_r &= fg

    head = fg & ((Y < NECK_Y) | hair)
    base = fg & ~arm_l & ~arm_r & ~leg_l & ~leg_r & ~head
    # 去掉孤立碎屑（<200px 的连通域）
    nb, labb, statb, _ = cv2.connectedComponentsWithStats(base.astype(np.uint8), connectivity=8)
    small = np.isin(labb, [i for i in range(1, nb) if statb[i, 4] < 600])
    base = base & ~small
    for nm in ("leg_l", "leg_r"):
        pass

    # ---- 肘部分割（用整条手臂掩码的上下端点定轴）----
    def split(mask, ax_):
        ys_, xs_ = np.where(mask)
        if not len(ys_):
            return mask, mask, (0, 0)
        p0 = (ax_[0][0], ax_[0][1])
        # 手端：沿轴方向投影最大的点
        vx, vy = ax_[1][0] - p0[0], ax_[1][1] - p0[1]
        L = np.hypot(vx, vy)
        ux, uy = vx / L, vy / L
        proj = (xs_ - p0[0]) * ux + (ys_ - p0[1]) * uy
        k = int(np.argmax(proj))
        p1 = (xs_[k], ys_[k])
        span = proj[k]
        d = span * ELBOW_RATIO
        ex, ey = p0[0] + ux * d, p0[1] + uy * d
        pr = (X - ex) * ux + (Y - ey) * uy
        return mask & (pr <= 12), mask & (pr >= -12), (ex, ey)

    up_l, fo_l, el = split(arm_l, axl)
    up_r, fo_r, er = split(arm_r, axr)
    print(f"左肘 ({el[0]:.0f},{el[1]:.0f})  右肘 ({er[0]:.0f},{er[1]:.0f})")

    # ---- 手臂层：被头发盖住的部分补成袖子色 ----
    def fill_hair(mask):
        holes = (mask & hair).astype(np.uint8)
        if holes.sum() < 20:
            return mask
        # 用 mask 内的原色做 inpaint，再把洞补进 mask
        rgb = A.astype(np.uint8).copy()
        inp = cv2.inpaint(rgb, holes, 4, cv2.INPAINT_TELEA)
        rgb[holes > 0] = inp[holes > 0]
        return rgb, mask | (holes > 0), holes

    def soft(m):
        return np.clip(cv2.GaussianBlur(m.astype(np.float32), (0, 0), 1.0), 0, 1)

    # 手臂层需要"补洞后的 RGB"，单独处理
    painted = {}
    for name, m in (("upper_l", up_l), ("fore_l", fo_l), ("upper_r", up_r), ("fore_r", fo_r)):
        res = fill_hair(m | (hair & (m | np.zeros_like(m))))
        if isinstance(res, tuple):
            rgb, mm, holes = res
            painted[name] = (rgb, mm)
        else:
            painted[name] = (A.astype(np.uint8), res)

    # ---- 归一化 ----
    bh = bot - top
    s = FIG_H / bh
    fig_cx = (left + right) / 2
    tx = CX - fig_cx * s
    ty = FEET_Y - bot * s
    M = np.array([[s, 0, tx], [0, s, ty]], np.float32)

    def warp(rgb, m):
        rgba = np.dstack([rgb.astype(np.float32), soft(m) * 255.0])
        rgba[..., :3] *= rgba[..., 3:4] / 255.0
        out = cv2.warpAffine(rgba, M, (CW, CH), flags=cv2.INTER_LANCZOS4,
                             borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
        a = out[..., 3:4]
        rgb2 = out[..., :3] * 255.0 / np.maximum(a, 1e-3)
        return np.clip(np.dstack([rgb2, a]), 0, 255).astype(np.uint8)

    out_layers = {}
    for name in ("base", "head", "leg_l", "leg_r"):
        m = {"base": base, "head": head, "leg_l": leg_l, "leg_r": leg_r}[name]
        out_layers[name] = warp(A.astype(np.uint8), m)
    for name, (rgb, mm) in painted.items():
        out_layers[name] = warp(rgb, mm)

    for name, arr in out_layers.items():
        Image.fromarray(arr, "RGBA").save(os.path.join(DST, name + ".webp"), "WEBP", quality=92, method=6)
        print(f"  {name:8s} alpha>128 占比 {(arr[...,3]>128).mean()*100:5.2f}%")

    def t(p):
        return [round(float(p[0]) * s + tx, 1), round(float(p[1]) * s + ty, 1)]

    s_hem = segments(fg, hem + 2)
    piv = {
        "upper_l": t(pjl),
        "upper_r": t(pjr),
        "fore_l": t(el), "fore_r": t(er),
        "head": t((fig_cx, NECK_Y)),
        "hip_l": t(((s_hem[0][0] + s_hem[0][1]) / 2, hem)),
        "hip_r": t(((s_hem[-1][0] + s_hem[-1][1]) / 2, hem)),
    }
    meta = {"src": os.path.basename(SRC), "canvas": [CW, CH], "scale": round(float(s), 5),
            "pivot": piv, "cut": {"neck_y": NECK_Y, "shoulder_y": SHOULDER_Y, "hem_y": int(hem)}}
    json.dump(meta, open(os.path.join(DST, "pivot.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    print("\n枢轴:", json.dumps(piv, ensure_ascii=False))

    # 调试：分层着色
    dbg = np.zeros((H, W, 3), np.uint8)
    dbg[base] = (60, 60, 60)
    dbg[up_l | fo_l] = (0, 200, 255)
    dbg[up_r | fo_r] = (0, 120, 255)
    dbg[leg_l] = (255, 200, 0)
    dbg[leg_r] = (255, 140, 0)
    dbg[head] = (120, 255, 120)
    cv2.imwrite(os.path.join(DBG, "v4b_mask.png"), dbg)
    hair_dbg = A.astype(np.uint8).copy()
    hair_dbg[hair] = (0.4 * hair_dbg[hair] + np.array([180, 0, 180]) * 0.6).astype(np.uint8)
    cv2.imwrite(os.path.join(DBG, "v4b_hair.png"), cv2.cvtColor(hair_dbg, cv2.COLOR_RGB2BGR))
    print("SAVED debug")


if __name__ == "__main__":
    build()
