# -*- coding: utf-8 -*-
"""关键帧序列 -> 透明 WebP（交叉淡入，格式和现有舞蹈素材一致）

流程：
  抠白底 -> 归一化(脚底线对齐/身高统一/水平居中) -> 关键帧间交叉淡入 + 轻微起伏
  -> 输出 WebP 动画（前端 <img src> 直接用，不需要改 JS）

用法：
  python mk_dance_webp.py --src designs/dance-kf/kemusan --keys p1 p2 ... \
      --out apps/shell/web/assets/assistant/kemusan.webp --height 486 \
      --hold 4 --fade 2 --dur 83
"""
import argparse
import glob
import os
from collections import deque

import numpy as np
from PIL import Image

WHITE_T = 244
PAD = 8


def alpha_from_white(A, pad=PAD, t=WHITE_T):
    """从四边漫水，把和边连通的白当背景挖掉（鞋底贴边的坑靠 pad 规避）。
    用 cv2.floodFill 做，纯 Python BFS 在 1500px 图上要十几秒。"""
    import cv2
    H, W, _ = A.shape
    P = np.full((H + pad * 2, W + pad * 2, 3), 255, np.int16)
    P[pad:pad + H, pad:pad + W] = A
    cand = (P.min(axis=2) >= t).astype(np.uint8) * 255
    HP, WP = cand.shape
    # 找一个边上的候选点做种子（正常情况下左上角就是背景）
    seeds = [(0, 0), (WP - 1, 0), (0, HP - 1), (WP - 1, HP - 1)]
    ff = np.zeros((HP + 2, WP + 2), np.uint8)
    for sx, sy in seeds:
        if cand[sy, sx] == 0:
            continue
        if ff[sy + 1, sx + 1]:
            continue
        cv2.floodFill(cand, ff, (sx, sy), 0,
                      flags=4 | (255 << 8) | cv2.FLOODFILL_MASK_ONLY)
    bg = ff[1:-1, 1:-1] > 0
    return ~bg[pad:pad + H, pad:pad + W]


def soft_alpha(A, fg, feather=1.4):
    import cv2
    a = fg.astype(np.float32)
    a = cv2.GaussianBlur(a, (0, 0), feather)
    mn = A.min(axis=2).astype(np.float32)
    bright = np.clip((250.0 - mn) / 12.0, 0, 1)
    a = np.minimum(a, np.maximum(bright, a * 0.85))
    return np.clip(a, 0, 1)


def to_rgba(path):
    import cv2
    im = Image.open(path).convert("RGB")
    A = np.asarray(im).astype(np.int16)
    fg = alpha_from_white(A)
    # 背景的微弱渐变压不干净，边缘常留几个像素的噪点，会把包围盒撑到整幅画
    fg = cv2.morphologyEx(fg.astype(np.uint8), cv2.MORPH_OPEN,
                          np.ones((3, 3), np.uint8))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(fg, 8)
    keep = np.zeros_like(fg)
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] >= 1200:
            keep[lab == i] = 1
    fg = keep.astype(bool)
    al = soft_alpha(A, fg)
    ys, xs = np.where(fg)
    if not len(xs):
        raise RuntimeError("全白图：" + path)
    box = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
    rgba = np.dstack([A.astype(np.uint8), (al * 255).astype(np.uint8)])
    return Image.fromarray(rgba, "RGBA"), box


def foot_anchor(img, box):
    """用脚部（包围盒最下面 6% 的那些行）的水平重心做对位基准。
    手臂挥出去会把包围盒中心带偏，脚不会。"""
    a = np.array(img)[:, :, 3]
    x0, y0, x1, y1 = box
    h = y1 - y0
    band = a[max(y0, y1 - max(6, int(h * 0.06))):y1, :]
    ys, xs = np.where(band > 120)
    return (float(xs.mean()) if len(xs) else (x0 + x1) / 2.0), y1


def norm_frame(img, box, scale, baseline_y, center_x, anchor_x):
    """固定倍率缩放 + 脚底线对齐 + 按脚部重心水平对位。"""
    figure = img.crop(box)
    nw = max(1, round(figure.width * scale))
    nh = max(1, round(figure.height * scale))
    figure = figure.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new("RGBA", (1200, 1800), (0, 0, 0, 0))
    # 锚点是原图坐标，裁切后要减掉包围盒左边，否则整体右移 box[0]*scale
    left = round(center_x - (anchor_x - box[0]) * scale)
    top = round(baseline_y - nh)
    canvas.alpha_composite(figure, (left, top))
    return canvas


def bbox_of(img):
    a = np.array(img)[:, :, 3]
    ys, xs = np.where(a > 8)
    return xs.min(), ys.min(), xs.max() + 1, ys.max() + 1


def bbox_w(img):
    """非透明像素宽度的 1..99 分位，排除个别毛刺，避免越界。"""
    a = np.array(img)[:, :, 3]
    ys, xs = np.where(a > 8)
    return int(np.percentile(xs, 1)), int(np.percentile(xs, 99)) + 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--keys", nargs="+", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--height", type=int, default=486, help="输出 WebP 高度")
    ap.add_argument("--fig-h", type=int, default=0, help="统一身高(px)，0=自动取 85 分位")
    ap.add_argument("--dev", type=float, default=0.08, help="逐帧缩放修正上限(±)")
    ap.add_argument("--hold", type=int, default=4)
    ap.add_argument("--fade", type=int, default=2)
    ap.add_argument("--dur", type=int, default=83)
    ap.add_argument("--bob", type=float, default=5.0, help="整体起伏幅度 px")
    ap.add_argument("--quality", type=int, default=82)
    ap.add_argument("--loop", action="store_true", default=True)
    ap.add_argument("--report", default="", help="接触表输出路径")
    args = ap.parse_args()

    raws = []
    for k in args.keys:
        cand = sorted(glob.glob(os.path.join(args.src, f"*{k}_*.png"))) or \
               sorted(glob.glob(os.path.join(args.src, f"*{k}*.png")))
        if not cand:
            raise SystemExit(f"找不到 {k}")
        p = cand[-1]
        img, box = to_rgba(p)
        raws.append((k, img, box))
        print(f"{k}  bbox={box}  {img.size}")

    heights = [b[3] - b[1] for _, _, b in raws]
    fig_h = args.fig_h or int(np.median(heights))
    # 站立帧才是"真实身高"；蹲下的帧注意别被放大
    ref_h = float(np.percentile(heights, 85))
    scale0 = fig_h / ref_h
    print(f"身高基准 {fig_h}（各帧 {heights}），基准倍率 {scale0:.4f}")

    baseline_y = 1500
    center_x = 600
    anchors = [foot_anchor(img, box) for _, img, box in raws]
    frames = []
    for (k, img, box), (ax, ay) in zip(raws, anchors):
        h = box[3] - box[1]
        # 逐帧只做小幅缩放修正，防止蹲下/伸臂帧被拉成巨人
        dev = np.clip(fig_h / h, 1 - args.dev, 1 + args.dev)
        s = scale0 * dev
        f = norm_frame(img, box, s, baseline_y, center_x, ax)
        b = bbox_of(f)
        print(f"  {k} 倍率{s:.3f}(偏差{dev:.3f})  归一后 x={b[0]}..{b[2]} y={b[1]}..{b[3]}")
        frames.append(f)

    # 关键帧 -> 帧序列（hold + fade 交叉淡入，首尾闭环）
    seq = []
    n = len(frames)
    for i in range(n):
        cur, nxt = frames[i], frames[(i + 1) % n]
        for _ in range(args.hold):
            seq.append(cur)
        for j in range(1, args.fade + 1):
            t = j / (args.fade + 1)
            t = t * t * (3 - 2 * t)  # smoothstep
            seq.append(Image.blend(cur, nxt, t))

    # 整体轻微起伏（正弦），避免定格感
    out = []
    total = len(seq)
    for i, f in enumerate(seq):
        dy = args.bob * np.sin(2 * np.pi * i / total * 2)
        g = Image.new("RGBA", (1080, 1600), (0, 0, 0, 0))
        g.alpha_composite(f, (0, round(dy)))
        out.append(g)

    # 裁掉空白边，再统一缩到目标高度
    bs = [bbox_of(f) for f in out]
    x0 = min(b[0] for b in bs) - 16
    x1 = max(b[2] for b in bs) + 16
    y0 = min(b[1] for b in bs) - 16
    y1 = max(b[3] for b in bs) + 16
    out = [f.crop((x0, y0, x1, y1)) for f in out]
    w, h = out[0].size
    scale = args.height / h
    size = (max(2, round(w * scale)), args.height)
    out = [f.resize(size, Image.LANCZOS) for f in out]
    print("输出尺寸", size, "帧数", len(out), "时长", f"{len(out)*args.dur/1000:.2f}s")

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    out[0].save(args.out, save_all=True, append_images=out[1:],
                duration=args.dur, loop=0, quality=args.quality, method=6,
                lossless=False)
    print("SAVED", args.out, f"{os.path.getsize(args.out)//1024}KB")

    if args.report:
        # 接触表：抽 8 帧铺一行
        idx = [round(i * (len(out) - 1) / 7) for i in range(8)]
        th = [out[i] for i in idx]
        tw = sum(t.width for t in th)
        sheet = Image.new("RGB", (tw, args.height), (46, 48, 54))
        x = 0
        for t in th:
            sheet.paste(t, (x, 0), t)
            x += t.width
        sheet.save(args.report)
        print("SHEET", args.report)


if __name__ == "__main__":
    main()
