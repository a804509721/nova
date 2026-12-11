#!/usr/bin/env python3
"""Nova · 公众号草稿流水线

把 Markdown 变成一篇进了草稿箱的公众号文章：排版 HTML + 生成封面 + 上传素材 + 建草稿。
发布那一下微信不给未认证号开接口（48001），必须人工在后台点。

用法
    python3 wx_draft.py --file post.md                 # 标题取文内第一个 # 标题
    python3 wx_draft.py --file post.md --title "标题"
    python3 wx_draft.py --file post.md --digest "摘要"
    python3 wx_draft.py --file post.md --author "老赵"
    python3 wx_draft.py --file post.md --kind model     # 按方向换主题配色/栏目标签
    python3 wx_draft.py --file post.md --dry-run       # 只生成 HTML 和封面，不调接口
    echo "# 标题\n正文" | python3 wx_draft.py -       # 从 stdin 读

凭据
    ~/.config/nova/wechat.env   WX_APPID / WX_SECRET（chmod 600）
    可用 --env 指定其他文件。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

import requests

API = "https://api.weixin.qq.com/cgi-bin"
DEFAULT_ENV = os.path.expanduser("~/.config/nova/wechat.env")

# ---------------------------------------------------------------- 主题
# 按选题方向换主色调，正文统一深蓝灰，强调色各方向不同——既成体系又能一眼区分栏目。
KIND_THEME = {
    "code":  {"accent": "#2563EB", "deep": "#1E3A8A", "soft": "#EEF4FF", "tag": "源码实战"},
    "model": {"accent": "#7C3AED", "deep": "#4C1D95", "soft": "#F5F0FF", "tag": "模型前沿"},
    "news":  {"accent": "#0891B2", "deep": "#164E63", "soft": "#ECFEFF", "tag": "科技要闻"},
    "wb":    {"accent": "#059669", "deep": "#065F46", "soft": "#ECFDF5", "tag": "WorkBuddy 实战"},
}
ACCENT = KIND_THEME["code"]["accent"]
DEEP = KIND_THEME["code"]["deep"]
SOFT = KIND_THEME["code"]["soft"]
TAG = KIND_THEME["code"]["tag"]

INK = "#243247"        # 正文墨色（深蓝灰）
SUB = "#5B6B80"         # 次要文字
CODE_BG = "#111C2E"     # 代码块底色
CODE_FG = "#D7E3F4"     # 代码块字色

# 公众号会过滤大量 CSS，样式只用最保险的内联属性：display/margin/padding/
# border*/border-radius/color/font*/line-height/letter-spacing/text-align/background。
S: dict[str, str] = {}


def build_styles() -> None:
    """按当前主题重建样式表（编辑杂志风 v2）。

    v1 是「胶囊标签 + 色块序号 + 浅底结论卡」，篇篇雷同；v2 换成
    顶部渐变条 + 刊头 + 细线章节 + 竖线金句，视觉语言明显不同。
    公众号内联样式，避开 flex/position/伪元素。
    """
    global S
    S = {
        # 顶部主题渐变细条 + 刊头（替代旧胶囊标签）
        "topbar": (f"height:5px;border-radius:3px;margin:0 0 24px;"
                   f"background:linear-gradient(90deg,{ACCENT},{DEEP});"),
        "mast": (f"margin:0 0 30px;padding:0 0 14px;border-bottom:2px solid {ACCENT};"),
        "masttag": (f"display:inline-block;padding:3px 0 3px 12px;border-left:4px solid {ACCENT};"
                    f"font-size:13px;font-weight:bold;letter-spacing:2px;color:{ACCENT};"),
        "mastsub": f"margin-top:8px;font-size:12px;letter-spacing:1px;color:{SUB};",
        # 正文：去掉 justify（中英数字混排两端对齐会拉出参差感）
        "p": (f"margin:0 0 20px;font-size:16px;line-height:1.9;color:{INK};"
              "letter-spacing:.3px;"),
        "lead": (f"margin:0 0 28px;padding:2px 0 2px 18px;border-left:2px solid {ACCENT};"
                 f"font-size:16px;line-height:1.9;color:{DEEP};letter-spacing:.3px;"),
        # 章节：细线分隔 + 大号主题色序号，无背景块
        "h2": (f"margin:42px 0 20px;padding:0 0 10px;border-bottom:1px solid #E2E8F0;"
               f"font-size:20px;font-weight:bold;color:{DEEP};line-height:1.5;"),
        "h2num": (f"display:inline-block;margin-right:12px;color:{ACCENT};"
                  f"font-size:22px;font-weight:bold;letter-spacing:1px;"),
        "h3": (f"margin:28px 0 14px;padding-left:12px;border-left:3px solid {ACCENT};"
               f"font-size:17px;font-weight:bold;color:{DEEP};line-height:1.5;"),
        "quote": (f"margin:0 0 24px;padding:14px 18px;background:#F7F9FC;"
                  f"border-left:3px solid #C7D4E6;border-radius:0 6px 6px 0;"
                  f"color:{SUB};font-size:15px;line-height:1.85;"),
        # 金句：竖线 + 极浅底 + 描边小标（替代旧实心标签卡）
        "key": (f"margin:0 0 28px;padding:14px 18px;background:{SOFT};"
                f"border-left:4px solid {ACCENT};border-radius:0 8px 8px 0;"
                f"font-size:16px;line-height:1.85;color:{DEEP};font-weight:bold;"),
        "keylabel": (f"display:inline-block;margin:0 8px 4px 0;padding:1px 7px;"
                     f"border:1px solid {ACCENT};border-radius:3px;"
                     "font-size:11px;color:{ACCENT};font-weight:normal;letter-spacing:1px;"),
        "li": f"margin:0 0 12px;font-size:16px;line-height:1.85;color:{INK};",
        "ul": "margin:0 0 24px;padding-left:22px;",
        "code": (f"background:{SOFT};padding:2px 6px;border-radius:4px;"
                 f"font-size:14px;color:{DEEP};font-family:Menlo,Consolas,monospace;"),
        "prewrap": (f"margin:0 0 26px;background:{CODE_BG};border-radius:10px;overflow:hidden;"),
        "prebar": ("padding:9px 16px;background:#1B2A42;color:#8FA6C4;"
                   "font-size:12px;letter-spacing:.5px;font-family:Menlo,Consolas,monospace;"),
        "pre": "margin:0;padding:16px 18px;overflow-x:auto;",
        "precode": (f"font-size:13px;line-height:1.7;color:{CODE_FG};"
                    "font-family:Menlo,Consolas,monospace;white-space:pre;"),
        "hr": (f"margin:34px auto;width:64px;border:none;height:3px;"
               f"background:{ACCENT};border-radius:2px;"),
        "img": "max-width:100%;height:auto;display:block;margin:0 auto;border-radius:8px;",
        "cap": (f"margin:8px 0 26px;text-align:center;font-size:13px;"
                f"color:{SUB};line-height:1.6;"),
        "a": f"color:{ACCENT};text-decoration:none;border-bottom:1px solid {ACCENT};",
        "th": (f"padding:10px 12px;background:{DEEP};color:#FFFFFF;"
               "font-size:14px;font-weight:bold;text-align:left;"),
        "td": f"padding:10px 12px;border-bottom:1px solid #E6ECF4;font-size:14px;color:{INK};line-height:1.6;",
        "sig": (f"margin:30px 0 0;padding-top:16px;border-top:1px solid #E6ECF4;"
                f"color:{SUB};font-size:13px;line-height:1.8;"),
    }


build_styles()


def esc(t: str) -> str:
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def inline(t: str) -> str:
    """行内元素：转义 -> 行内代码/粗体/斜体/链接。"""
    t = esc(t)
    codes: list[str] = []

    def stash(m):
        codes.append(m.group(1))
        return f"\x00{len(codes) - 1}\x00"

    t = re.sub(r"`([^`]+)`", stash, t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", t)
    t = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<em>\1</em>", t)
    t = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", rf'<a style="{S["a"]}" href="\2">\1</a>', t)
    t = re.sub(r"\x00(\d+)\x00", lambda m: f'<code style="{S["code"]}">{codes[int(m.group(1))]}</code>', t)
    return t


def _cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def md_to_html(md: str, with_tag: bool = False) -> str:
    """把 Markdown 转成公众号能吃的内联样式 HTML。"""
    lines = md.replace("\r\n", "\n").split("\n")
    out: list[str] = []
    if with_tag:  # H1 已在 main 里抽走做封面标题，这里补编辑风刊头
        out.append(f'<section style="{S["topbar"]}"></section>')
        out.append(f'<section style="{S["mast"]}">'
                   f'<span style="{S["masttag"]}">{TAG}</span>'
                   f'<div style="{S["mastsub"]}">NOVA · 每日技术贴</div></section>')
    i, n = 0, len(lines)
    h2no = 0
    lead_done = False
    in_list = False  # 列表开合状态：修旧版用 out[-1] 判断导致每项新开一层 ul 的阶梯缩进

    def close_list():
        nonlocal in_list
        if in_list:
            out.append("</ul>")
            in_list = False

    while i < n:
        ln = lines[i]
        s = ln.strip()

        # 代码块
        if s.startswith("```"):
            close_list()
            lang = s[3:].strip()
            buf = []
            i += 1
            while i < n and not lines[i].strip().startswith("```"):
                buf.append(esc(lines[i]))
                i += 1
            i += 1
            bar = lang or "CODE"
            out.append(f'<section style="{S["prewrap"]}">'
                       f'<section style="{S["prebar"]}">{esc(bar)}</section>'
                       f'<pre style="{S["pre"]}"><code style="{S["precode"]}">'
                       + "\n".join(buf) + "</code></pre></section>")
            continue

        # 空行
        if not s:
            close_list()
            i += 1
            continue

        # 分隔线
        if re.fullmatch(r"[-*_]{3,}", s):
            close_list()
            out.append(f'<hr style="{S["hr"]}"/>')
            i += 1
            continue

        # 表格：表头 + |---|---| + 数据行
        if ("|" in s and i + 1 < n
                and re.fullmatch(r"[|:\-\s]+", lines[i + 1].strip())
                and "-" in lines[i + 1]):
            close_list()
            head = _cells(s)
            i += 2
            rows = []
            while i < n and "|" in lines[i] and lines[i].strip():
                rows.append(_cells(lines[i]))
                i += 1
            ths = "".join(f'<th style="{S["th"]}">{inline(c)}</th>' for c in head)
            trs = []
            for r in rows:
                trs.append("<tr>" + "".join(f'<td style="{S["td"]}">{inline(c)}</td>' for c in r) + "</tr>")
            out.append('<table style="width:100%;border-collapse:collapse;margin:0 0 26px;">'
                       f'<thead><tr>{ths}</tr></thead><tbody>{"".join(trs)}</tbody></table>')
            continue

        # 标题
        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            close_list()
            level, text = len(m.group(1)), m.group(2).strip()
            if level == 1:
                # H1 已做封面标题，正文里不再重复
                lead_done = True
            elif level == 2:
                h2no += 1
                out.append(f'<h2 style="{S["h2"]}">'
                           f'<span style="{S["h2num"]}">{h2no:02d}</span>{inline(text)}</h2>')
            else:
                out.append(f'<h3 style="{S["h3"]}">{inline(text)}</h3>')
            i += 1
            continue

        # 引用（可多行）
        if s.startswith(">"):
            close_list()
            buf = []
            while i < n and lines[i].strip().startswith(">"):
                buf.append(re.sub(r"^\s*>\s?", "", lines[i]))
                i += 1
            body = "<br/>".join(inline(x) for x in buf if x.strip())
            out.append(f'<blockquote style="{S["quote"]}">{body}</blockquote>')
            continue

        # 无序列表
        if re.match(r"^[-*+]\s+", s):
            if not in_list:
                out.append(f'<ul style="{S["ul"]}">')
                in_list = True
            item = re.sub(r"^[-*+]\s+", "", s)
            out.append(f'<li style="{S["li"]}">{inline(item)}</li>')
            i += 1
            continue

        # 有序列表
        if re.match(r"^\d+[.)]\s+", s):
            close_list()
            buf = []
            while i < n and re.match(r"^\d+[.)]\s+", lines[i].strip()):
                buf.append(re.sub(r"^\d+[.)]\s+", "", lines[i].strip()))
                i += 1
            items = "".join(f'<li style="{S["li"]}">{inline(x)}</li>' for x in buf)
            out.append(f'<ol style="{S["ul"]}">{items}</ol>')
            continue

        # 图片（外链在公众号会被过滤，这里保留标签并提示）
        m = re.match(r"^!\[([^\]]*)\]\(([^)]+)\)\s*$", s)
        if m:
            close_list()
            alt, src = m.group(1), m.group(2)
            im = f'<img style="{S["img"]}" src="{esc(src)}" alt="{esc(alt)}"/>'
            if alt and not alt.lower().startswith("fig"):
                im += f'<p style="{S["cap"]}">{esc(alt)}</p>'
            out.append(im)
            i += 1
            continue

        # 段落：合并连续非空行
        close_list()
        buf = [s]
        i += 1
        while i < n:
            nx = lines[i].strip()
            if (not nx or nx.startswith(("#", ">", "```", "![", "- ", "* ", "+ "))
                    or re.match(r"^\d+[.)]\s", nx) or re.fullmatch(r"[-*_]{3,}", nx)
                    or ("|" in nx and i + 1 < n and "-" in lines[i + 1])):
                break
            buf.append(nx)
            i += 1
        joined = "".join(buf)

        # 整段加粗 = 结论卡片（正文里那条「教训/结论」），升级成高亮块
        km = re.fullmatch(r"\*\*(.+)\*\*", joined)
        if km:
            out.append(f'<section style="{S["key"]}">'
                       f'<span style="{S["keylabel"]}">结论</span>{km.group(1)}</section>')
            continue

        body = "<br/>".join(inline(x) for x in buf)
        style = "p" if lead_done else "lead"
        lead_done = True
        out.append(f'<p style="{S[style]}">{body}</p>')

    close_list()
    return "\n".join(out)


# ---------------------------------------------------------------- 封面
FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
]


def _load_font(size: int):
    from PIL import ImageFont
    for path in FONT_CANDIDATES:
        if not os.path.exists(path):
            continue
        for idx in range(4):
            try:
                f = ImageFont.truetype(path, size, index=idx)
                box = f.getbbox("中文")
                if box[2] - box[0] > size * 0.5:  # 这个 index 能画出中文字形
                    return f
            except Exception:
                continue
    raise RuntimeError("找不到可用的中文字体，请装 fonts-noto-cjk")


# 行首禁则：这些标点不允许出现在行首
PUNCT_LEAD = "，。、；：？！）》」』】…,.;:?!)]}"


def _hex(c: str) -> tuple[int, int, int]:
    c = c.lstrip("#")
    return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)


def _tokens(text: str) -> list[str]:
    """断行单元：连续英文/数字/斜杠作为一个整体，中文逐字。"""
    return re.findall(r"[A-Za-z0-9][A-Za-z0-9._/-]*|.", text)


def _fit_lines(text: str, font, max_w: int, draw) -> list[str]:
    """按 token 贪心断行，不拆英文单词。"""
    lines: list[str] = []
    cur = ""
    for t in _tokens(text):
        if draw.textlength(cur + t, font=font) <= max_w:
            cur += t
        else:
            if cur:
                lines.append(cur)
            cur = t if draw.textlength(t, font=font) <= max_w else t[:1]
    if cur:
        lines.append(cur)
    return lines


def make_cover(title: str, out_path: str, accent: str = ACCENT, tag: str = TAG) -> str:
    """900x383 封面：深色渐变 + 网格 + 光晕 + 栏目标签，标题按像素宽断行。"""
    from PIL import Image, ImageDraw, ImageFont

    W, H = 900, 383
    r0, g0, b0 = _hex(accent)
    deep = (int(r0 * 0.28), int(g0 * 0.28), int(b0 * 0.34))
    mid = (int(r0 * 0.52), int(g0 * 0.52), int(b0 * 0.58))

    img = Image.new("RGB", (W, H), deep)
    d = ImageDraw.Draw(img)

    # 斜向渐变：左上深 -> 右下主色
    for y in range(H):
        for_x = None  # 逐行画，行内再做水平渐变
        for x in range(0, W, 3):
            k = (x / W * 0.5 + y / H * 0.5)
            col = (int(deep[0] + (mid[0] - deep[0]) * k),
                   int(deep[1] + (mid[1] - deep[1]) * k),
                   int(deep[2] + (mid[2] - deep[2]) * k))
            d.rectangle([x, y, x + 3, y + 1], fill=col)

    # 细网格纹理
    grid = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    for x in range(40, W, 46):
        gd.line([(x, 0), (x, H)], fill=(255, 255, 255, 12), width=1)
    for y in range(0, H, 46):
        gd.line([(0, y), (W, y)], fill=(255, 255, 255, 12), width=1)
    img = Image.alpha_composite(img.convert("RGBA"), grid)

    # 右侧同心光环
    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(glow)
    for rad, a in ((300, 12), (220, 14), (145, 16)):
        od.ellipse([W - 120 - rad, H / 2 - rad, W - 120 + rad, H / 2 + rad],
                   outline=(255, 255, 255, a), width=2)
    od.ellipse([W - 150, H / 2 - 30, W - 90, H / 2 + 30], fill=(255, 255, 255, 20))
    img = Image.alpha_composite(img, glow).convert("RGB")
    d = ImageDraw.Draw(img)

    # 左上栏目标签胶囊
    ftag = _load_font(19)
    tw = d.textlength(tag, font=ftag)
    d.rounded_rectangle([44, 34, 44 + tw + 40, 34 + 38], radius=19, fill=accent)
    d.text((64, 42), tag, font=ftag, fill=(255, 255, 255))

    # 标题按真实像素宽断行（英文单词不拆）
    pad = 88
    max_w = W - pad * 2
    size = 54 if len(title) <= 16 else 44 if len(title) <= 26 else 36
    font = _load_font(size)
    lines = _fit_lines(title, font, max_w, d)[:4]

    # 行首禁则：标点不落行首
    lines = [ln for ln in lines]
    for j in range(1, len(lines)):
        while lines[j] and lines[j][0] in PUNCT_LEAD and len(lines[j]) > 1:
            lines[j - 1] += lines[j][0]
            lines[j] = lines[j][1:]

    line_h = int(size * 1.38)
    total = line_h * len(lines)
    y = (H - total) // 2 + 2
    for ln in lines:
        tw = d.textlength(ln, font=font)
        # 轻微投影提升可读
        d.text(((W - tw) / 2 + 2, y + 2), ln, font=font, fill=(0, 0, 0))
        d.text(((W - tw) / 2, y), ln, font=font, fill=(255, 255, 255))
        y += line_h

    # 底部主色短线 + 落款
    d.rounded_rectangle([44, H - 46, 44 + 62, H - 42], radius=2, fill=accent)
    fsign = _load_font(16)
    d.text((118, H - 54), "NOVA · 每日技术贴", font=fsign, fill=(190, 208, 232))

    img.save(out_path, "PNG")
    return out_path


# ---------------------------------------------------------------- 接口
def load_env(path: str) -> tuple[str, str]:
    if not os.path.exists(path):
        sys.exit(f"缺少凭据文件 {path}（需含 WX_APPID / WX_SECRET）")
    conf = {}
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            conf[k.strip()] = v.strip().strip('"').strip("'")
    appid = os.environ.get("WX_APPID") or conf.get("WX_APPID")
    secret = os.environ.get("WX_SECRET") or conf.get("WX_SECRET")
    if not appid or not secret:
        sys.exit("WX_APPID / WX_SECRET 不全")
    return appid, secret


def get_token(appid: str, secret: str) -> str:
    cache = os.path.expanduser("~/.config/nova/.wx_token.json")
    try:
        c = json.load(open(cache))
        if c.get("appid") == appid and c.get("expire", 0) > time.time() + 300:
            return c["token"]
    except Exception:
        pass
    # stable_token：重复调用不会把旧 token 踢下线（普通 /token 会互相踢）
    r = requests.post(f"{API}/stable_token", json={
        "grant_type": "client_credential", "appid": appid,
        "secret": secret, "force_refresh": False}, timeout=20).json()
    if "access_token" not in r:
        sys.exit(f"取 token 失败: {r}")
    try:
        json.dump({"appid": appid, "token": r["access_token"],
                   "expire": time.time() + r.get("expires_in", 7200)}, open(cache, "w"))
        os.chmod(cache, 0o600)
    except Exception:
        pass
    return r["access_token"]


def upload_cover(token: str, path: str) -> str:
    with open(path, "rb") as f:
        r = requests.post(f"{API}/material/add_material",
                          params={"access_token": token, "type": "image"},
                          files={"media": (os.path.basename(path), f, "image/png")},
                          timeout=45).json()
    if "media_id" not in r:
        sys.exit(f"封面上传失败: {r}")
    return r["media_id"]


def upload_inline_image(token: str, path: str) -> str:
    """正文内嵌图：走 media/uploadimg，返回 mmbiz 地址（不会占永久素材配额）。"""
    mime = "image/png" if path.lower().endswith(".png") else "image/jpeg"
    with open(path, "rb") as f:
        r = requests.post(f"{API}/media/uploadimg", params={"access_token": token},
                          files={"media": (os.path.basename(path), f, mime)},
                          timeout=60).json()
    if "url" not in r:
        print(f"[warn] 正文图上传失败 {path}: {r}")
        return ""
    return r["url"]


def inline_images(token: str, md: str, base_dir: str) -> str:
    """把本地图片路径换成公众号可显示的 mmbiz 地址；外链原样保留。"""
    def repl(m):
        alt, src = m.group(1), m.group(2)
        if src.startswith(("http://", "https://")):
            return m.group(0)
        p = src if os.path.isabs(src) else os.path.join(base_dir, src)
        if not os.path.exists(p):
            print(f"[warn] 图片不存在，已跳过: {src}")
            return ""
        url = upload_inline_image(token, p)
        return f"![{alt}]({url})" if url else ""
    return re.sub(r"!\[([^\]]*)\]\(([^)]+)\)", repl, md)


def add_draft(token: str, title: str, author: str, digest: str,
              content: str, thumb: str, source_url: str = "") -> dict:
    payload = {"articles": [{
        "title": title[:64],
        "author": author[:8],
        "digest": digest[:120],
        "content": content,
        "content_source_url": source_url,
        "thumb_media_id": thumb,
        "need_open_comment": 1,
        "only_fans_can_comment": 0,
    }]}
    return requests.post(f"{API}/draft/add", params={"access_token": token},
                         data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                         timeout=45).json()


def to_plain(md: str, limit: int = 118) -> str:
    t = re.sub(r"^#{1,6}\s*", "", md, flags=re.M)
    t = re.sub(r"```.*?```", "", t, flags=re.S)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"[*_>`#\-]", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t[:limit]


# ---------------------------------------------------------------- main
def main() -> None:
    global ACCENT, DEEP, SOFT, TAG
    ap = argparse.ArgumentParser(description="Markdown -> 公众号草稿")
    ap.add_argument("--file", "-f", help="Markdown 文件，- 表示 stdin")
    ap.add_argument("--title", "-t", default="")
    ap.add_argument("--digest", "-d", default="")
    ap.add_argument("--author", "-a", default="老赵")
    ap.add_argument("--kind", default="code", choices=list(KIND_THEME), help="选题方向，决定主题配色")
    ap.add_argument("--accent", default="", help="覆盖主色，如 #3B82F6")
    ap.add_argument("--env", default=DEFAULT_ENV)
    ap.add_argument("--dry-run", action="store_true", help="只生成 HTML/封面，不调接口")
    ap.add_argument("--out", default="/tmp/wx_preview.html")
    ap.add_argument("--cover", default="/tmp/wx_cover.png")
    args = ap.parse_args()

    if args.file == "-" or (not args.file and not sys.stdin.isatty()):
        md = sys.stdin.read()
    elif args.file:
        md = open(args.file, encoding="utf-8").read()
    else:
        ap.error("需要 --file 或 stdin")

    if not md.strip():
        sys.exit("内容为空")

    th = KIND_THEME[args.kind]
    ACCENT, DEEP, SOFT, TAG = th["accent"], th["deep"], th["soft"], th["tag"]
    if args.accent:
        ACCENT = args.accent
        r, g, b = _hex(ACCENT)
        DEEP = f"#{int(r*0.5):02X}{int(g*0.5):02X}{int(b*0.55):02X}"
        SOFT = f"#{int(r*0.06+238):02X}{int(g*0.06+238):02X}{int(b*0.06+248):02X}"
    build_styles()

    title = args.title.strip()
    if not title:
        m = re.search(r"^#\s+(.+)$", md, flags=re.M)
        title = m.group(1).strip() if m else "未命名文章"
        if m:
            md = md[:m.start()] + md[m.end():]

    base_dir = (os.path.dirname(os.path.abspath(args.file))
                if args.file and args.file != "-" else os.getcwd())

    if args.dry_run:
        html = md_to_html(md, with_tag=True)
        cover = make_cover(title, args.cover, ACCENT, TAG)
        open(args.out, "w", encoding="utf-8").write(
            f'<meta charset="utf-8"><div style="max-width:677px;margin:0 auto;'
            f'font-family:-apple-system,sans-serif;padding:20px;">{html}</div>')
        print(f"[dry-run] 方向: {args.kind}  标签: {TAG}")
        print(f"[dry-run] 标题: {title}")
        print(f"[dry-run] HTML: {args.out}  ({len(html)} 字节)")
        print(f"[dry-run] 封面: {cover}")
        return

    appid, secret = load_env(args.env)
    token = get_token(appid, secret)
    md = inline_images(token, md, base_dir)      # 本地图 -> mmbiz 地址
    html = md_to_html(md, with_tag=True)
    cover = make_cover(title, args.cover, ACCENT, TAG)
    thumb = upload_cover(token, cover)
    digest = args.digest.strip() or to_plain(md)
    r = add_draft(token, title, args.author, digest, html, thumb)
    if r.get("media_id"):
        print("✅ 已进草稿箱")
        print(f"   media_id: {r['media_id']}")
        print(f"   标题: {title}")
        print("   下一步: 公众平台 → 草稿箱 → 打开这篇 → 插商品卡 / 点发布")
        print("   后台: https://mp.weixin.qq.com/")
    else:
        print(f"❌ 建草稿失败: {r}")
        sys.exit(1)


if __name__ == "__main__":
    main()
