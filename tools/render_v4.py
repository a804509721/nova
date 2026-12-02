# -*- coding: utf-8 -*-
"""puppet_v4 分层素材的多角度验证渲染

按运行时同样的顺序与枢轴合成：leg_l → leg_r → base → upper → fore → head
"""
import json
import os

from PIL import Image

DST = r"D:\nova\apps\shell\web\assets\assistant\puppet_v4"
OUT = r"D:\nova\animchk"
meta = json.load(open(os.path.join(DST, "pivot.json"), encoding="utf-8"))
PIV = meta["pivot"]
W, H = meta["canvas"]

ORDER = ["leg_l", "leg_r", "base", "upper_l", "fore_l", "upper_r", "fore_r", "head"]


def load():
    L = {}
    for n in ORDER:
        L[n] = Image.open(os.path.join(DST, n + ".webp")).convert("RGBA")
    return L


def rot(img, piv, deg):
    if not deg:
        return img
    # 绕 piv 旋转，保持整幅画布
    return img.rotate(deg, resample=Image.BICUBIC, center=tuple(piv), fillcolor=(0, 0, 0, 0))


def compose(L, pose):
    c = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    # 腿：先绕髋转，再整体随躯干 sway（这里简化：只绕髋）
    for n in ("leg_l", "leg_r"):
        a = pose.get(n, 0)
        c = Image.alpha_composite(c, rot(L[n], PIV["hip_" + n[-1]], a))
    c = Image.alpha_composite(c, rot(L["base"], [CX, 900], pose.get("lean", 0)))
    for side in ("l", "r"):
        su = pose.get("upper_" + side, 0)
        sf = pose.get("fore_" + side, 0)
        # 前臂：先跟随肩，再绕肘
        f = rot(L["fore_" + side], PIV["fore_" + side], sf)
        f = rot(f, PIV["upper_" + side], su)
        c = Image.alpha_composite(c, rot(L["upper_" + side], PIV["upper_" + side], su))
        c = Image.alpha_composite(c, f)
    c = Image.alpha_composite(c, rot(L["head"], PIV["head"], pose.get("head", 0)))
    return c


CX = W // 2


def on_bg(img, bg=(46, 48, 54)):
    b = Image.new("RGB", img.size, bg)
    b.paste(img, (0, 0), img)
    return b


def main():
    L = load()
    poses = [
        ("0° 静止", {}),
        ("双臂 25°", {"upper_l": -25, "upper_r": 25, "fore_l": -8, "fore_r": 8}),
        ("双臂 45°", {"upper_l": -45, "upper_r": 45, "fore_l": -12, "fore_r": 12}),
        ("抬腿 + 扭胯", {"leg_l": -16, "leg_r": 6, "upper_l": -20, "upper_r": 30, "head": 6}),
    ]
    cells = []
    for label, p in poses:
        img = compose(L, p)
        cells.append((label, on_bg(img)))
        img.save(os.path.join(OUT, f"v4_pose_{len(cells)}.png"))

    cw, ch = cells[0][1].size
    sc = 0.55
    tw, th = int(cw * sc), int(ch * sc)
    sheet = Image.new("RGB", (tw * len(cells), th), (30, 32, 38))
    for i, (label, img) in enumerate(cells):
        sheet.paste(img.resize((tw, th), Image.LANCZOS), (i * tw, 0))
    sheet.save(os.path.join(OUT, "v4_poses_grid.png"))
    print("SAVED", os.path.join(OUT, "v4_poses_grid.png"), sheet.size)


if __name__ == "__main__":
    main()
