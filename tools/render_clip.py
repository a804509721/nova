# -*- coding: utf-8 -*-
"""puppet_v4 关键帧预演：把舞蹈 clip 用 PIL 合成成 GIF / 接触表

clip 数据格式与将要写进 assistant_puppet_v4.js 的完全一致：
  { "name": {"dur": 毫秒, "keys": [(t, {通道: 值}), ...]} }
通道（角度为度，正值/负值方向已按素材实测校准）：
  ul / ur  上臂（左负=外张，右正=外张）
  fl / fr  前臂（相对上臂补偿）
  ll / lr  大腿（绕髋，左负=往外抬）
  head     头（正=往画面右歪）
  sway     躯干倾斜（正=向右倾）
  bounce   整体上下（正=向下）
  dx       整体左右
"""
import json
import math
import os

from PIL import Image

DST = r"D:\nova\apps\shell\web\assets\assistant\puppet_v4"
OUT = r"D:\nova\animchk"
meta = json.load(open(os.path.join(DST, "pivot.json"), encoding="utf-8"))
PIV = meta["pivot"]
W, H = meta["canvas"]
CX = W // 2

CLIPS = {
    # 科目三：甩手 + 扭胯 + 原地踏步（前臂限幅 ±55，超过肘部会变薄）
    "kemusan": {"dur": 2000, "keys": [
        (0.000, {"ul": -32, "ur": 32, "fl": 20, "fr": -20, "ll": 0, "lr": 0, "sway": 0, "bounce": 0, "head": 0}),
        (0.125, {"ul": -48, "ur": 10, "fl": 26, "fr": -40, "sway": -7, "bounce": -5, "head": -5}),
        (0.250, {"ul": -10, "ur": 48, "fl": 40, "fr": -26, "sway": 7, "bounce": -5, "head": 5}),
        (0.375, {"ul": -42, "ur": 42, "fl": 22, "fr": -22, "ll": -14, "lr": 0, "sway": 2, "bounce": -9, "head": 2}),
        (0.500, {"ul": -48, "ur": 48, "fl": 18, "fr": -18, "ll": -4, "lr": 0, "sway": 0, "bounce": -2, "head": 0}),
        (0.625, {"ul": -46, "ur": 14, "fl": 20, "fr": -46, "ll": 0, "lr": 12, "sway": -6, "bounce": -8, "head": -4}),
        (0.750, {"ul": -14, "ur": 46, "fl": 46, "fr": -20, "ll": 0, "lr": 4, "sway": 6, "bounce": -6, "head": 4}),
        (0.875, {"ul": -40, "ur": 40, "fl": 24, "fr": -24, "sway": -3, "bounce": -3, "head": -2}),
        (1.000, {"ul": -32, "ur": 32, "fl": 20, "fr": -20, "ll": 0, "lr": 0, "sway": 0, "bounce": 0, "head": 0}),
    ]},
    # 叮叮当当：双手收到腰胸前，肘外张，交替"比心/弹指"
    "dingding": {"dur": 1600, "keys": [
        (0.000, {"ul": -26, "ur": 26, "fl": 55, "fr": -55, "sway": 0, "head": 0, "bounce": 0}),
        (0.125, {"ul": -31, "ur": 22, "fl": 42, "fr": -62, "sway": -3, "head": -4, "bounce": -3}),
        (0.250, {"ul": -22, "ur": 31, "fl": 62, "fr": -42, "sway": 3, "head": 4, "bounce": -3}),
        (0.375, {"ul": -32, "ur": 21, "fl": 40, "fr": -64, "sway": -2, "head": -3, "bounce": -1}),
        (0.500, {"ul": -21, "ur": 32, "fl": 64, "fr": -40, "sway": 2, "head": 3, "bounce": -3}),
        (0.625, {"ul": -31, "ur": 24, "fl": 44, "fr": -60, "sway": -3, "head": -4, "bounce": -3}),
        (0.750, {"ul": -24, "ur": 31, "fl": 60, "fr": -44, "sway": 3, "head": 4, "bounce": -1}),
        (0.875, {"ul": -27, "ur": 25, "fl": 52, "fr": -58, "sway": -1, "head": -2, "bounce": -2}),
        (1.000, {"ul": -26, "ur": 26, "fl": 55, "fr": -55, "sway": 0, "head": 0, "bounce": 0}),
    ]},
    # 海草舞：手臂波浪（前臂在折叠与伸展之间交替）+ 全身软摆
    "haicao": {"dur": 2400, "keys": [
        (0.000, {"ul": -30, "ur": 30, "fl": 30, "fr": -30, "sway": 0, "bounce": 0, "head": 0}),
        (0.167, {"ul": -44, "ur": 20, "fl": 58, "fr": -14, "sway": -8, "bounce": -4, "head": -7}),
        (0.333, {"ul": -18, "ur": 46, "fl": 12, "fr": -56, "sway": 8, "bounce": -4, "head": 7}),
        (0.500, {"ul": -40, "ur": 40, "fl": 46, "fr": -46, "sway": 0, "bounce": -9, "head": 0}),
        (0.667, {"ul": -18, "ur": 46, "fl": 12, "fr": -56, "sway": 8, "bounce": -4, "head": 7}),
        (0.833, {"ul": -44, "ur": 20, "fl": 58, "fr": -14, "sway": -8, "bounce": -4, "head": -7}),
        (1.000, {"ul": -30, "ur": 30, "fl": 30, "fr": -30, "sway": 0, "bounce": 0, "head": 0}),
    ]},
}

ORDER = ["leg_l", "leg_r", "base", "upper_l", "fore_l", "upper_r", "fore_r", "head"]


def smooth(t):
    return t * t * (3 - 2 * t)


def sample(clip, t):
    keys = clip["keys"]
    for i in range(len(keys) - 1):
        t0, v0 = keys[i]
        t1, v1 = keys[i + 1]
        if t0 <= t <= t1:
            k = 0 if t1 == t0 else (t - t0) / (t1 - t0)
            k = smooth(k)
            out = {}
            for ch in set(v0) | set(v1):
                a = v0.get(ch, 0)
                b = v1.get(ch, 0)
                out[ch] = a + (b - a) * k
            return out
    return dict(keys[-1][1])


def rot(img, piv, deg):
    if abs(deg) < 0.01:
        return img
    return img.rotate(deg, resample=Image.BICUBIC, center=tuple(piv), fillcolor=(0, 0, 0, 0))


def compose(L, p):
    c = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    for n in ("leg_l", "leg_r"):
        c = Image.alpha_composite(c, rot(L[n], PIV["hip_" + n[-1]], p.get(n, 0)))
    base = rot(L["base"], [CX, 980], p.get("sway", 0))
    c = Image.alpha_composite(c, base)
    for side in ("l", "r"):
        su = p.get("u" + side, 0)
        sf = p.get("f" + side, 0)
        f = rot(L["fore_" + side], PIV["fore_" + side], sf)
        f = rot(f, PIV["upper_" + side], su)
        c = Image.alpha_composite(c, rot(L["upper_" + side], PIV["upper_" + side], su))
        c = Image.alpha_composite(c, f)
    c = Image.alpha_composite(c, rot(L["head"], PIV["head"], p.get("head", 0)))
    if p.get("bounce") or p.get("dx"):
        d = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d.paste(c, (int(p.get("dx", 0)), int(p.get("bounce", 0))), c)
        c = d
    return c


def main():
    L = {n: Image.open(os.path.join(DST, n + ".webp")).convert("RGBA") for n in ORDER}
    os.makedirs(OUT, exist_ok=True)
    for name, clip in CLIPS.items():
        frames = int(clip["dur"] / 1000 * 12)
        imgs = []
        for i in range(frames):
            t = i / frames
            p = sample(clip, t)
            c = compose(L, p)
            bg = Image.new("RGB", (W, H), (34, 36, 42))
            bg.paste(c, (0, 0), c)
            imgs.append(bg.resize((W // 2, H // 2), Image.LANCZOS))
        gif = os.path.join(OUT, f"v4_{name}.gif")
        imgs[0].save(gif, save_all=True, append_images=imgs[1:],
                     duration=int(clip["dur"] / frames), loop=0, optimize=True)
        print("SAVED", gif, f"{frames}帧")
        # 接触表
        pick = [imgs[i] for i in range(0, frames, max(1, frames // 6))][:6]
        tw, th = pick[0].size
        sheet = Image.new("RGB", (tw * len(pick), th), (20, 22, 26))
        for i, im in enumerate(pick):
            sheet.paste(im, (i * tw, 0))
        sheet.save(os.path.join(OUT, f"v4_{name}_sheet.png"))
        print("  sheet", sheet.size)


if __name__ == "__main__":
    main()
