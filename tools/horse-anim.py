#!/usr/bin/env python3
# 奔马 GIF：手绘轮廓 + 两段 IK 四腿 + gallop 相位
import math, os, sys
from PIL import Image, ImageDraw

W, H = 640, 400
SS = 4
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "uploads", "horse_frames")

INK     = (44, 34, 23)
INK_FAR = (92, 80, 62)
GROUND_Y = 332
HIP = (264, 228)
SHO = (390, 226)


def bez(p0, p1, p2, p3, n=26):
    o = []
    for i in range(n + 1):
        t = i / n
        mt = 1 - t
        o.append((mt**3*p0[0] + 3*mt*mt*t*p1[0] + 3*mt*t*t*p2[0] + t**3*p3[0],
                  mt**3*p0[1] + 3*mt*mt*t*p1[1] + 3*mt*t*t*p2[1] + t**3*p3[1]))
    return o


def chain(segs, n=26):
    pts = []
    for s in segs:
        pts += bez(*s, n=n)
    return pts


# 躯干：臀端 238 / 胸端 418；背线微凹，腹线后收
BODY_P = chain([
    ((376, 184), (340, 178), (300, 178), (270, 186)),
    ((270, 186), (256, 192), (243, 200), (238, 210)),
    ((238, 210), (236, 222), (244, 232), (254, 238)),
    ((254, 238), (288, 250), (340, 252), (382, 242)),
    ((382, 242), (400, 240), (414, 232), (418, 218)),
    ((418, 218), (420, 202), (400, 186), (376, 184)),
])

# 颈 + 头（颈长 89 ≈ 0.59 肩高）
NECK_P = chain([
    ((376, 184), (392, 160), (412, 136), (434, 116)),   # 颈脊
    ((434, 116), (446, 118), (456, 124), (466, 132)),   # 枕骨→额
    ((466, 132), (478, 142), (488, 150), (496, 156)),   # 鼻梁
    ((496, 156), (501, 161), (500, 167), (494, 170)),   # 口吻（圆钝）
    ((494, 170), (486, 174), (474, 176), (462, 174)),   # 下唇→下颚
    ((462, 174), (450, 176), (438, 184), (426, 197)),   # 腮→喉
    ((426, 197), (416, 205), (406, 211), (398, 216)),   # 喉→颈前
    ((398, 216), (388, 208), (380, 196), (376, 184)),   # 颈前根→肩隆
])
EAR = [(426, 120), (434, 97), (449, 118)]

# 尾巴：向后飘
TAIL = chain([
    ((238, 206), (210, 178), (170, 184), (140, 212)),
    ((140, 212), (132, 226), (139, 244), (152, 252)),
    ((152, 252), (145, 233), (153, 212), (172, 200)),
    ((172, 200), (200, 190), (226, 196), (238, 216)),
])


def ik(hx, hy, tx, ty, L1, L2, sign):
    dx, dy = tx - hx, ty - hy
    d = math.hypot(dx, dy) or 1e-6
    dmax = L1 + L2 - 0.3
    if d > dmax:
        tx, ty = hx + dx/d*dmax, hy + dy/d*dmax
        dx, dy, d = tx - hx, ty - hy, dmax
    a = (L1*L1 - L2*L2 + d*d) / (2*d)
    h = math.sqrt(max(0.0, L1*L1 - a*a))
    ux, uy = dx/d, dy/d
    mx, my = hx + ux*a, hy + uy*a
    return (mx - sign*h*uy, my + sign*h*ux), (tx, ty)


def smooth(u):
    return u*u*(3 - 2*u)


def hoof(s, reach=30, depth=98, lift=56):
    s %= 1.0
    if s < 0.34:                       # 支撑相：匀速后移
        u = s/0.34
        return (reach - 2*reach*u, depth)
    u = (s - 0.34)/0.66                # 摆动相：快速前送 + 抬蹄
    return (-reach + 2*reach*smooth(u), depth - lift*math.sin(math.pi*u))


L1, L2 = 60, 48


def leg(d, hx, hy, tx, ty, sign, color, near):
    knee, foot = ik(hx, hy, tx, ty, L1, L2, sign)
    wu = 22 if near else 18
    wl = 13 if near else 10
    mrx, mry = (26, 14) if near else (21, 11)
    d.ellipse([(hx-mrx)*SS, (hy-mry)*SS, (hx+mrx)*SS, (hy+mry)*SS], fill=color)
    d.line([hx*SS, hy*SS, knee[0]*SS, knee[1]*SS], fill=color, width=int(wu*SS))
    d.line([knee[0]*SS, knee[1]*SS, foot[0]*SS, foot[1]*SS], fill=color, width=int(wl*SS))
    for p, w in ((knee, wu*0.52), (foot, wl*0.66)):
        d.ellipse([(p[0]-w)*SS, (p[1]-w)*SS, (p[0]+w)*SS, (p[1]+w)*SS], fill=color)
    hw = 7 if near else 6
    d.polygon([((foot[0]-hw*0.78)*SS, (foot[1]-6)*SS), ((foot[0]+hw*0.78)*SS, (foot[1]-6)*SS),
               ((foot[0]+hw)*SS, (foot[1]+6)*SS), ((foot[0]-hw)*SS, (foot[1]+6)*SS)], fill=color)


def sky(d):
    top, bot = (241, 246, 251), (209, 219, 230)
    for y in range(int(GROUND_Y*SS)):
        t = y/(GROUND_Y*SS)
        d.line([0, y, W*SS, y], fill=tuple(int(top[i] + (bot[i]-top[i])*t) for i in range(3)))
    for y in range(int(GROUND_Y*SS), H*SS):
        t = (y - GROUND_Y*SS)/((H-GROUND_Y)*SS)
        d.line([0, y, W*SS, y], fill=(int(233-15*t), int(222-17*t), int(199-19*t)))


def frame(t, fn):
    im = Image.new("RGB", (W*SS, H*SS), (255, 255, 255))
    d = ImageDraw.Draw(im)
    sky(d)

    bob = -6*math.sin(2*math.pi*t)
    nod = 2.2*math.sin(2*math.pi*t + 0.4)

    # 速度线
    for i, (y, x0, ln) in enumerate([(188, 44, 90), (222, 24, 74), (256, 50, 84), (290, 18, 60)]):
        off = (t*260*(1 + i*0.12)) % 200
        xa = x0 - off
        while xa < 205:
            xb = min(xa + ln, 205)
            if xb > 8:
                d.line([max(xa, 4)*SS, (y+bob*0.4)*SS, xb*SS, (y+bob*0.4)*SS],
                       fill=(152, 168, 184), width=int(2.4*SS))
            xa += 130

    # 尘团
    for i in range(8):
        ph = (t + i*0.125) % 1.0
        cx = 215 - ph*200
        cy = GROUND_Y - 3 - 9*math.sin(ph*math.pi)*0.6
        r = 6 + 14*ph
        d.ellipse([(cx-r)*SS, (cy-r*0.5)*SS, (cx+r)*SS, (cy+r*0.5)*SS], fill=(168, 152, 124))

    def sh(pts):
        return [(x*SS, (y+bob)*SS) for x, y in pts]

    # 远侧腿
    s = (t + 0.10) % 1
    dx, dy = hoof(s)
    leg(d, HIP[0]-15, HIP[1]+bob, HIP[0]-15+dx, HIP[1]+dy, 1, INK_FAR, False)

    s = (t + 0.62) % 1
    dx, dy = hoof(s, reach=32, depth=100, lift=60)
    leg(d, SHO[0]-15, SHO[1]+bob, SHO[0]-15+dx, SHO[1]+dy, 1, INK_FAR, False)

    # 尾巴
    wag = 8*math.sin(2*math.pi*t + 1.0)
    d.polygon(sh([(x, y+wag*((240-x)/90.0)) for x, y in TAIL]), fill=INK)

    # 躯干
    d.polygon(sh(BODY_P), fill=INK)

    # 颈 + 头
    d.polygon(sh([(x, y + nod*max(0, (x-378)/140.0)) for x, y in NECK_P]), fill=INK)
    d.polygon(sh([(x, y + nod*0.85) for x, y in EAR]), fill=INK)

    # 鬃毛（沿颈脊上缘，随风飘）
    mane = []
    for i in range(18):
        u = i/17
        bx = 378 + (434-378)*u
        by = 186 + (116-186)*u
        w = 15*math.sin(math.pi*u)*(0.8 + 0.35*math.sin(4*math.pi*t - u*3.4))
        mane.append((bx-w-4, by+9))
    for i in range(17, -1, -1):
        u = i/17
        bx = 378 + (434-378)*u
        by = 186 + (116-186)*u
        mane.append((bx+1, by-1))
    d.polygon(sh(mane), fill=INK)

    # 近侧腿
    s = t % 1
    dx, dy = hoof(s)
    leg(d, HIP[0], HIP[1]+bob, HIP[0]+dx, HIP[1]+dy, 1, INK, True)

    s = (t + 0.52) % 1
    dx, dy = hoof(s, reach=32, depth=100, lift=60)
    leg(d, SHO[0], SHO[1]+bob, SHO[0]+dx, SHO[1]+dy, 1, INK, True)

    # 眼
    ex, ey = 458, 146 + bob + nod*0.7
    d.ellipse([(ex-2.3)*SS, (ey-2.3)*SS, (ex+2.3)*SS, (ey+2.3)*SS], fill=(247, 243, 233))

    im.resize((W, H), Image.LANCZOS).save(fn)


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    if len(sys.argv) > 1 and sys.argv[1] == "preview":
        for i in range(4):
            frame(i/4.0, f"{OUT}/prev_{i}.png")
        print("ok")
    else:
        N = 24
        for i in range(N):
            frame(i/N, f"{OUT}/f_{i:03d}.png")
        print(N)
